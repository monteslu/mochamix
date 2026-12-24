import {
  compatible,
  type Taste,
  planSet,
  dynamics,
  identity,
  gridEntries,
  phraseProfile,
  rehearse,
  phaseMiss,
  type ProgramTrack,
  type Direction,
  type Memory,
  type Brief,
} from './director.js';
import { save, sections, scopeIds, saved, marks, matches, pair, type Rule } from './preparation.js';
/**
 * Auto DJ (Mixxx's, plus beat-aware transitions): plays a queue of library tracks hands-free.
 * The playing deck is the "out" deck; the next queued track is pre-loaded on the other deck.
 * At the transition point the incoming deck is beat-synced to the outgoing one, started on a
 * bar line, the crossfader rides across over `transition_time` seconds with a bass swap at
 * the midpoint, then the old deck stops and the next track is loaded into it.
 *
 * Modes (Mixxx names):
 *   0 full track: fade during the last `transition_time` seconds
 *   1 fade at outro: start fading at the track's outro start marker (else as 0)
 *   2 skip silence: like 0, but measured from the outro END marker (the last audible sound),
 *     and the incoming track starts at its intro start (first sound)
 * A negative transition time is a pause between tracks, no overlap.
 */

import {
  AUTODJ,
  AutoDjKeys,
  MASTER,
  MasterKeys,
  MarkerKeys,
  deck as deckGroup,
  DeckKeys,
  type ControlBus,
} from '@dj/control-bus';

import { getDeckTrack } from './deck-state.js';
import { getDeckAudio } from './deck-audio.js';
import {
  handoff,
  localBar,
  pickTrack,
  vocalOverlap,
  type Energy,
  type PickResult,
  type Candidate,
} from './smart-dj.js';

export interface AutoDjDeps {
  library: () => Promise<ProgramTrack[]>;
  scratch?: (deck: number, stop: boolean) => Promise<unknown>;
  radar: (seed: number) => Promise<Array<{ track: Candidate; score: number }>>;

  bus: ControlBus;
  /** Load library track `id` onto deck `d` (resolves when it is on the deck). */
  load: (d: number, id: number, accept?: () => boolean) => Promise<void>;
  /** Persist the queue. */
  save: (queue: number[]) => void;
  now?: () => number;
}

/** When (seconds into the outgoing track) to start the transition. Pure. */
export function transitionStartSec(
  mode: number,
  durationSec: number,
  transitionSec: number,
  markers: { outroStartSec?: number; outroEndSec?: number },
): number {
  const t = Math.max(0, transitionSec);
  if (mode === 1 && markers.outroStartSec != null && markers.outroStartSec > 0)
    return markers.outroStartSec;
  const end =
    mode === 2 && markers.outroEndSec != null && markers.outroEndSec > 0
      ? markers.outroEndSec
      : durationSec;
  return Math.max(0, end - t);
}

export class AutoDj {
  queue: number[] = [];
  private readonly offs: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Deck currently feeding the master (0-based). */
  private outDeck = 0;
  smart = false;
  energy: Energy = 'steady';
  favorite: number | null = null;
  suggestion: PickResult | null = null;
  message = '';
  linkStatus = 'Disconnected';
  linkProject = '';
  private linkedId = '';
  private linkSession = '';
  private linkTimer?: ReturnType<typeof setInterval>;
  private polling = false;
  private ack?: string;
  private result?: string;
  async link(a: {
    op: 'connect' | 'disconnect' | 'status' | 'edit';
    bpm?: number;
    deck?: number;
    bars?: number;
  }) {
    if (!window.dj.liveLink) throw Error('Live delivery needs the desktop app');
    if (a.op === 'disconnect' || a.op === 'connect') {
      this.unlink();
      if (a.op === 'connect') {
        this.linkSession = crypto.randomUUID();
        this.linkTimer = setInterval(() => void this.heartbeat(), 1500);
        await this.heartbeat();
      }
    }
    if (a.op === 'edit') {
      if (!this.linkedId) throw Error('Connect to Cheerion before requesting a mix');
      return window.dj.liveLink({
        op: 'edit',
        projectId: this.linkedId,
        bpm: a.bpm,
        bars: a.bars,
        deck: a.deck,
      });
    }
    return { connected: !!this.linkedId, project: this.linkProject, status: this.linkStatus };
  }
  shared: Taste = {};
  private unlink() {
    this.shared = {};
    clearInterval(this.linkTimer);
    this.linkSession = this.linkedId = this.linkProject = '';
    this.linkStatus = 'Disconnected';
    this.ack = this.result = undefined;
    this.notify();
  }
  private async heartbeat() {
    if (this.polling || !this.linkSession) return;
    this.polling = true;
    const session = this.linkSession;
    try {
      const { bus } = this.deps;
      const d = this.enabled()
        ? this.outDeck
        : bus.get(this.g(1), DeckKeys.play) &&
            (!bus.get(this.g(0), DeckKeys.play) || bus.get(MASTER, MasterKeys.crossfader) > 0)
          ? 1
          : 0;
      const reply = await window.dj.liveLink!({
        op: 'poll',
        session,
        deck: d + 1,
        track: getDeckTrack(d).title?.slice(0, 512) ?? '',
        ack: this.ack,
        result: this.result,
      });
      if (session !== this.linkSession) return;
      this.shared = reply.preferences ?? {};
      this.linkStatus = reply.progress || 'Connected';
      this.linkedId = reply.projectId ?? '';
      this.linkProject = reply.project ?? '';
      const cmd = reply.command;
      if (!cmd || cmd.id === this.ack) return;
      this.ack = cmd.id;
      try {
        if (cmd.op === 'deliver' && cmd.trackId) {
          const target = cmd.deck ? cmd.deck - 1 : 1 - d;
          const g = this.g(target);
          const free = () =>
            session === this.linkSession &&
            !this.enabled() &&
            !this.mixing &&
            !bus.get(g, DeckKeys.play) &&
            !bus.get(g, DeckKeys.scratching) &&
            !bus.get(g, DeckKeys.trackLoaded);
          if (this.enabled()) {
            this.add([cmd.trackId]);
            this.result = 'Gig edit added to Auto DJ';
          } else if (free() && !bus.get(g, DeckKeys.loading)) {
            await this.deps.load(target, cmd.trackId, free);
            this.result = 'Gig edit loaded on deck ' + (target + 1);
          } else this.result = 'Deck busy. Gig edit saved to library.';
        } else if (cmd.op === 'next') {
          if (!this.enabled() || this.mixing) throw Error('Start Auto DJ and wait for a free deck');
          void this.transition();
          this.result = 'Mix requested';
        } else if (['like', 'dislike', 'ease', 'build', 'steady'].includes(cmd.op)) {
          const rating = cmd.op === 'like' ? 1 : cmd.op === 'dislike' ? -1 : undefined;
          const trackId = getDeckTrack(d).libraryId;
          if (rating && trackId)
            await window.dj.gig?.({
              op: 'rate',
              rating,
              trackId,
              bpm: bus.get(this.g(d), DeckKeys.bpm),
            });
          await this.direct({
            op: 'feedback',
            rating,
            energy: rating ? undefined : (cmd.op as Energy),
          });
          this.result = 'Received ' + cmd.op;
        }
      } catch (e) {
        this.result = String(e).slice(0, 500);
      }
    } catch (e) {
      if (session === this.linkSession) {
        this.linkedId = '';
        this.shared = {};
        this.linkStatus = String(e);
      }
    } finally {
      this.polling = false;
      this.notify();
    }
  }
  private brief?: Brief;
  private startedAt = 0;
  private lastSong?: number;
  private lastTransition?: number;
  private recovery = '';
  private memory = saved<Memory>('director-taste', { songs: {}, pairs: {} });
  async direct(request: Direction) {
    const a = this.outDeck,
      b = this.inDeck();
    if (request.op === 'status')
      return {
        handoffs: this.handoffs,
        preferences: this.shared,
        brief: this.brief,
        queue: this.queue,
        recovery: this.recovery,
        mixing: this.mixing,
        deck: a + 1,
        track: getDeckTrack(a).title,
      };
    if (request.op === 'reset') {
      this.brief = undefined;
      this.memory = { songs: {}, pairs: {} };
      save('director-taste', this.memory);
      return { reset: true };
    }
    if (request.op === 'rehearse') return this.testMix(a, b);
    if (this.mixing || this.starting) throw Error('Wait for the current handoff');
    const rev = this.revision;
    const library = await this.deps.library();
    const rule = saved<Rule | null>('source', null),
      ids = await scopeIds(rule);
    if (rev !== this.revision || this.mixing || this.starting)
      throw Error('Queue changed. Plan again.');
    const current = [a, b].find((d) => this.deps.bus.get(this.g(d), DeckKeys.play));
    const seed =
      current == null ? undefined : library.find((t) => t.id === getDeckTrack(current).libraryId);
    const brief = structuredClone(request.brief ?? this.brief);
    if (request.op === 'feedback') {
      if (request.rating && seed) {
        const name = identity(seed),
          last = library.find((t) => t.id === this.lastTransition);
        this.memory.songs[name] = (this.memory.songs[name] ?? 0) + Math.sign(request.rating);
        if (seed.genre) {
          const genres = (this.memory.genres ??= {});
          const genre = JSON.stringify(seed.genre.toLowerCase());
          genres[genre] = (genres[genre] ?? 0) + Math.sign(request.rating);
        }
        if (last && seed.id === this.lastSong) {
          const key = identity(last) + name;
          this.memory.pairs[key] = (this.memory.pairs[key] ?? 0) + Math.sign(request.rating);
        }
        save('director-taste', this.memory);
      }
      if (!brief) {
        if (request.energy) this.setEnergy(request.energy);
        return { energy: this.energy, planned: false };
      }
      if (request.energy) brief.curve = [request.energy];
      if (this.startedAt)
        brief.minutes = Math.max(1, brief.minutes - (Date.now() - this.startedAt) / 60000);
    }
    if (!brief) throw Error('Supply a set brief');
    const pool = library.filter((t) => !rule || (matches(t, rule) && (!ids || ids.has(t.id))));
    const result = planSet(
      pool,
      brief,
      { ...this.memory, shared: this.shared },
      this.deps.bus.get(AUTODJ, AutoDjKeys.transition),
      seed,
      this.enabled() ? this.heard : new Set(),
    );
    if (request.op !== 'plan' && result.set.length) {
      this.brief = brief;
      this.startedAt = this.enabled() ? Date.now() : 0;
      this.smart = true;
      this.energy = brief.curve[0]!;
      this.setQueue(result.set.map((x) => x.id));
    }
    return result;
  }
  private handoffs: {
    score: number;
    deltaDb: number;
    dipDb: number;
    blocked: boolean;
    from: string;
    to: string;
    recovery: string;
  }[] = [];
  private testMix(a: number, b: number) {
    const left = getDeckAudio(a),
      right = getDeckAudio(b);
    if (!left || !right) throw Error('Load two decks to rehearse');
    const x = this.timing(a),
      y = this.timing(b),
      fixed = pair(a, b);
    const seconds = Math.min(
      fixed?.seconds ?? this.deps.bus.get(AUTODJ, AutoDjKeys.transition),
      x.duration - x.seconds,
      y.duration,
    );
    const ratio = x.bpm / y.bpm;
    const grid =
      Math.abs(ratio - 1) < 0.1 &&
      [a, b].every(
        (d) =>
          this.deps.bus.get(this.g(d), DeckKeys.firstBeatFrame) >= 0 &&
          !this.deps.bus.get(this.g(d), DeckKeys.variableTempo),
      );
    const { bus } = this.deps;
    const strip = (d: number) => {
      const group = this.g(d);
      return {
        gain:
          bus.get(group, DeckKeys.mute) > 0.5
            ? 0
            : bus.get(group, DeckKeys.pregain) * bus.get(group, DeckKeys.volume),
        orientation: bus.get(group, DeckKeys.orientation),
      };
    };
    const profile = phraseProfile(marks(b));
    const entries = fixed
      ? [fixed.into]
      : [
          0,
          ...profile
            .filter((x) => x.at < y.duration * 0.35 && x.role !== 'release')
            .map((x) => x.at),
        ];
    return {
      grid,
      profile,
      outgoing: phraseProfile(marks(a)),
      levels: [dynamics(left, x.bpm), dynamics(right, y.bpm)],
      seconds,
      tests:
        seconds > 0
          ? rehearse(
              left,
              right,
              Math.max(x.seconds, fixed?.out ?? x.duration - seconds),
              grid && !fixed
                ? gridEntries(entries, bus.get(this.g(b), DeckKeys.firstBeatFrame) / right.sampleRate,
                    y.bpm, y.duration - seconds * ratio)
                : entries,
              seconds,
              grid && fixed?.strategy !== 'natural' ? ratio : 1,
              grid
                ? {
                    bar: 240 / y.bpm,
                    first: this.deps.bus.get(this.g(b), DeckKeys.firstBeatFrame) / right.sampleRate,
                  }
                : undefined,
              {
                outgoing: strip(a),
                incoming: strip(b),
                side: a === 0 ? -1 : 1,
                curve: bus.get(MASTER, MasterKeys.crossfaderCurve),
                reverse: bus.get(MASTER, MasterKeys.crossfaderReverse) > 0.5,
              },
            )
          : [],
    };
  }
  private heard = new Set<number>();
  private session = 0;
  private revision = 0;
  private mixing = false;
  private starting = false;
  private pending: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();

  constructor(private readonly deps: AutoDjDeps) {
    const { bus } = deps;
    const pulse = (key: string, fn: () => void) =>
      this.offs.push(
        bus.connect(AUTODJ, key, (v) => {
          if (v > 0.5) {
            bus.set(AUTODJ, key, 0);
            fn();
          }
        }),
      );
    this.offs.push(
      bus.connect(AUTODJ, AutoDjKeys.enabled, (v) => (v > 0.5 ? this.start() : this.stop())),
    );
    pulse(AutoDjKeys.fadeNow, () => void this.transition());
    pulse(AutoDjKeys.skipNext, () => {
      if (this.queue.length) this.remove(0);
      else if (this.suggestion) {
        this.heard.add(this.suggestion.track.id);
        this.refresh();
      }
    });
    pulse(AutoDjKeys.shufflePlaylist, () => this.shuffle());
  }

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private notify() {
    for (const l of this.listeners) l();
  }
  private changed() {
    this.deps.save(this.queue);
    this.refresh();
  }
  setQueue(ids: number[]) {
    this.queue = [...ids];
    this.changed();
  }
  add(ids: number[]) {
    this.queue.push(...ids);
    this.changed();
  }
  remove(index: number) {
    this.queue.splice(index, 1);
    this.changed();
  }
  shuffle() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j]!, this.queue[i]!];
    }
    this.changed();
  }

  setSmart(on: boolean) {
    this.smart = on;
    this.refresh();
  }
  setEnergy(energy: Energy) {
    this.energy = energy;
    this.refresh();
  }
  likeCurrent() {
    this.favorite = this.favorite === null ? getDeckTrack(this.outDeck).libraryId : null;
    this.refresh();
  }
  private g(d: number) {
    return deckGroup(d + 1);
  }
  private inDeck() {
    return 1 - this.outDeck;
  }
  private enabled() {
    return this.deps.bus.get(AUTODJ, AutoDjKeys.enabled) > 0.5;
  }
  private active(session: number) {
    return this.session === session && this.enabled();
  }
  private stop() {
    ++this.session;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.suggestion = null;
    this.starting = false;
    this.mixing = false;
    this.notify();
  }
  private fail(reason: unknown) {
    this.message = reason instanceof Error ? reason.message : String(reason);
    this.deps.bus.set(AUTODJ, AutoDjKeys.enabled, 0);
  }
  // Serialize decodes. A late load cannot become the next track after a skip,
  // a change of direction, or a manual request arriving during analysis.
  private schedule(fn: (session: number) => Promise<void>) {
    const session = this.session;
    this.pending = this.pending
      .then(async () => {
        if (this.active(session)) await fn(session);
      })
      .catch((e) => {
        if (this.active(session)) this.fail(e);
      });
    return this.pending;
  }
  private refresh() {
    ++this.revision;
    this.suggestion = null;
    this.message = '';
    this.notify();
    if (this.enabled() && !this.starting && !this.mixing)
      void this.schedule((s) => this.prepare(this.inDeck(), s).then(() => {}));
  }
  private async select(seed: number | null, exclude: number[] = []) {
    const [tracks, ranked] = await Promise.all([
      this.deps.library(),
      seed === null ? [] : this.deps.radar(seed),
    ]);
    const rule = saved<Rule | null>('source', null);
    const ids = await scopeIds(rule);
    const pool = rule
      ? tracks.filter((t) => t.id === seed || (matches(t, rule) && (!ids || ids.has(t.id))))
      : tracks;
    const choose = (heard: Set<number>) =>
      pickTrack(
        pool,
        seed,
        heard,
        this.energy,
        this.favorite,
        new Map(ranked.map((r) => [r.track.id, r.score])),
      );
    const pick = choose(new Set([...this.heard, ...exclude]));
    if (pick) return pick;
    if (saved('repeat', false)) {
      const again = choose(new Set(exclude));
      if (again) {
        this.heard.clear();
        return again;
      }
    }
    const track = tracks.find(
      (t) => t.id === saved('reserve', 0) && t.id !== seed && !exclude.includes(t.id),
    );
    return track ? { track, why: ['Reserve'] } : null;
  }
  private async prepare(d: number, session: number): Promise<number | undefined> {
    let failures = 0;
    const bus = this.deps.bus;
    while (this.active(session)) {
      const rev = this.revision;
      const seed = d === this.outDeck ? null : getDeckTrack(this.outDeck).libraryId;
      if (this.brief && !this.queue.length) return;
      const threshold = saved('refill', 0);
      if (
        !this.brief &&
        this.smart &&
        threshold > 0 &&
        this.queue.length < threshold &&
        !this.suggestion
      ) {
        const next = await this.select(this.queue.at(-1) ?? seed, this.queue);
        if (!this.active(session)) return;
        if (rev !== this.revision) continue;
        if (next) {
          this.queue.push(next.track.id);
          this.deps.save(this.queue);
          this.notify();
          continue;
        }
      }
      if (this.smart && !this.queue.length && !this.suggestion) {
        const pick = await this.select(seed);
        if (!this.active(session)) return;
        if (rev !== this.revision) continue;
        this.suggestion = pick;
        if (!pick) this.message = 'No unplayed tracks left. Add a request or restart Auto DJ.';
        this.notify();
      }
      const id = this.queue[0] ?? this.suggestion?.track.id;
      if (id == null) return;
      const g = this.g(d);
      if (bus.get(g, DeckKeys.play) || bus.get(g, DeckKeys.scratching))
        throw new Error('Release the incoming deck to use Auto DJ.');
      if (getDeckTrack(d).libraryId !== id || !bus.get(g, DeckKeys.trackLoaded)) {
        try {
          await this.deps.load(d, id);
        } catch (e) {
          if (!this.active(session)) return;
          if (rev !== this.revision) continue;
          if (this.brief && this.queue.length > 1 && ++failures <= 3) {
            this.queue.shift();
            this.deps.save(this.queue);
            this.recovery = 'Skipped unavailable track';
            continue;
          }
          if (!this.suggestion || ++failures >= 3) throw e;
          this.heard.add(id);
          this.suggestion = null;
          continue;
        }
      }
      if (!this.active(session)) return;
      if (rev !== this.revision) continue;
      if (!bus.get(g, DeckKeys.trackLoaded) || getDeckTrack(d).libraryId !== id)
        throw new Error('The next track did not load.');
      if (this.smart && !marks(d).length && typeof localStorage !== 'undefined') {
        const labels = sections(bus, d);
        if (labels.length) save('marks/' + id, labels);
      }
      return id;
    }
  }
  private consume(id: number) {
    this.lastTransition = this.lastSong;
    this.lastSong = id;
    this.heard.add(id);
    if (this.queue[0] === id) {
      this.queue.shift();
      this.deps.save(this.queue);
    }
    this.suggestion = null;
    this.notify();
  }
  private start() {
    const { bus } = this.deps;
    this.session++;
    this.heard.clear();
    this.handoffs = [];
    this.startedAt = Date.now();
    this.suggestion = null;
    this.message = '';
    this.starting = true;
    this.outDeck =
      bus.get(this.g(1), DeckKeys.play) > 0.5 && bus.get(this.g(0), DeckKeys.play) <= 0.5 ? 1 : 0;
    void this.schedule(async (session) => {
      const d = this.outDeck;
      if (!bus.get(this.g(d), DeckKeys.play)) {
        const first = await this.prepare(d, session);
        if (!this.active(session)) return;
        if (first == null) return this.fail(this.message || 'Add tracks or turn on Smart DJ.');
        bus.set(MASTER, MasterKeys.crossfader, d === 0 ? -1 : 1);
        bus.set(this.g(d), DeckKeys.playPosition, 0);
        bus.set(this.g(d), DeckKeys.play, 1);
        this.consume(first);
      } else {
        const current = getDeckTrack(d).libraryId;
        if (current != null) this.heard.add(current);
      }
      this.starting = false;
      this.timer = setInterval(() => this.tick(), 100);
      await this.prepare(this.inDeck(), session);
    });
  }

  private tick() {
    if (this.mixing || this.starting || !this.enabled()) return;
    const { bus } = this.deps;
    const g = this.g(this.outDeck);
    const dur = bus.get(g, DeckKeys.duration);
    if (!(dur > 0)) return;
    const frames = bus.get(g, DeckKeys.trackSamples);
    const seconds = (f: number) => (f >= 0 && frames > 0 ? (f * dur) / frames : undefined);
    let at = transitionStartSec(
      bus.get(AUTODJ, AutoDjKeys.mode),
      dur,
      bus.get(AUTODJ, AutoDjKeys.transition),
      {
        outroStartSec: seconds(bus.get(g, MarkerKeys.outroStartPosition)),
        outroEndSec: seconds(bus.get(g, MarkerKeys.outroEndPosition)),
      },
    );
    const plan = pair(this.outDeck, this.inDeck());
    const limit = saved('limit', 0);
    if (plan) at = Math.min(dur - plan.seconds, plan.out);
    else if (this.smart)
      at = Math.min(at, marks(this.outDeck).find((x) => x.label === 'Outro')?.at ?? at);
    if (limit > 0) at = Math.min(at, limit);
    if (bus.get(g, DeckKeys.playPosition) * dur >= at || !bus.get(g, DeckKeys.play))
      void this.transition();
  }

  private timing(d: number) {
    const bus = this.deps.bus,
      g = this.g(d);
    const frames = bus.get(g, DeckKeys.trackSamples);
    const duration = bus.get(g, DeckKeys.duration);
    const seconds = bus.get(g, DeckKeys.playPosition) * duration;
    const sr = frames / duration;
    const bpm = bus.get(g, DeckKeys.fileBpm);
    const map =
      this.smart && bus.get(g, DeckKeys.variableTempo)
        ? localBar(getDeckTrack(d).downbeatFrames, seconds * sr, sr, bpm)
        : null;
    const bar = 240 / bpm;
    const elapsed = seconds - Math.max(0, bus.get(g, DeckKeys.firstBeatFrame)) / sr;
    const remaining =
      map?.remaining ?? (bpm > 0 && sr > 0 ? bar - (((elapsed % bar) + bar) % bar) : 0);
    return {
      seconds,
      duration,
      bpm: map?.bpm ?? bpm,
      remaining: remaining / (bus.get(g, DeckKeys.rateRatio) || 1),
    };
  }

  async transition() {
    if (this.starting || this.mixing || !this.enabled()) return;
    this.mixing = true;
    return this.schedule(async (session) => {
      const a = this.outDeck,
        b = this.inDeck();
      const { bus } = this.deps;
      const id = await this.prepare(b, session);
      if (!this.active(session)) return;
      if (id == null) {
        bus.set(AUTODJ, AutoDjKeys.enabled, 0);
        return;
      }
      const ag = this.g(a),
        bg = this.g(b);
      const plan = pair(a, b);
      const seconds = plan?.seconds ?? bus.get(AUTODJ, AutoDjKeys.transition);
      const rev = this.revision;
      const out = this.timing(a);
      if (
        seconds >= 0 &&
        bus.get(ag, DeckKeys.play) &&
        out.remaining < out.duration - out.seconds
      ) {
        await sleep(Math.min(4000, out.remaining * 1000));
      }
      if (!this.active(session)) return;
      if (rev !== this.revision) {
        this.mixing = false;
        this.refresh();
        return;
      }
      if (
        getDeckTrack(b).libraryId !== id ||
        bus.get(bg, DeckKeys.play) ||
        bus.get(bg, DeckKeys.scratching)
      )
        throw new Error('Incoming deck changed. Auto DJ stopped.');
      this.recovery = '';
      const preview =
        this.smart && seconds > 0 && getDeckAudio(a) && getDeckAudio(b) ? this.testMix(a, b) : null;
      const choice = preview?.tests[0];
      if (choice?.silent && bus.get(ag, DeckKeys.play)) {
        this.consume(id);
        this.mixing = false;
        this.recovery = 'Skipped silent entry';
        this.refresh();
        return;
      }
      const intro = bus.get(bg, MarkerKeys.introStartPosition);
      const frames = bus.get(bg, DeckKeys.trackSamples);
      const skip = bus.get(AUTODJ, AutoDjKeys.mode) === 2;
      bus.set(
        bg,
        DeckKeys.playPosition,
        plan
          ? plan.into / bus.get(bg, DeckKeys.duration)
          : this.smart && choice && !skip
            ? choice.into / bus.get(bg, DeckKeys.duration)
            : skip && intro > 0 && frames > 0
              ? intro / frames
              : this.smart
                ? (marks(b).find((m) => m.label === 'Intro')?.at ?? 0) /
                  bus.get(bg, DeckKeys.duration)
                : 0,
      );
      const side = a === 0 ? -1 : 1;
      if (seconds < 0) {
        bus.set(ag, DeckKeys.play, 0);
        await sleep(-seconds * 1000);
        if (!this.active(session)) return;
        if (rev !== this.revision || getDeckTrack(b).libraryId !== id)
          throw new Error('Queue changed during the pause.');
        this.consume(id);
        bus.set(MASTER, MasterKeys.crossfader, -side);
        bus.set(bg, DeckKeys.play, 1);
      } else {
        const ok = await this.blend(session, a, b, seconds, preview?.grid);
        if (!this.active(session)) return;
        if (!ok) {
          this.heard.add(id);
          if (this.queue[0] === id) this.queue.shift();
          this.deps.save(this.queue);
          this.mixing = false;
          this.refresh();
          return;
        }
        this.consume(id);
      }
      if (!this.active(session)) return;
      if (choice) {
        this.handoffs.push({
          score: choice.score,
          deltaDb: choice.deltaDb,
          dipDb: choice.dipDb,
          blocked: choice.blocked,
          from: getDeckTrack(a).title ?? '',
          to: getDeckTrack(b).title ?? '',
          recovery: this.recovery,
        });
        if (this.handoffs.length > 100) this.handoffs.shift();
      }
      this.outDeck = b;
      this.mixing = false;
      this.message = '';
      this.notify();
      await this.prepare(a, session);
    });
  }

  private async blend(session: number, a: number, b: number, seconds: number, grid = true) {
    const { bus } = this.deps;
    const ag = this.g(a),
      bg = this.g(b);
    const left = this.timing(a),
      right = this.timing(b);
    const side = a === 0 ? -1 : 1;
    const close =
      grid &&
      pair(a, b)?.strategy !== 'natural' &&
      left.bpm > 0 &&
      right.bpm > 0 &&
      Math.abs(left.bpm / right.bpm - 1) < 0.1;
    // Don't fight another tempo owner or a manual pitch slider.
    const free = (g: string) =>
      !bus.get(g, DeckKeys.syncEnabled) &&
      !bus.get(g, DeckKeys.rateRatioOverride) &&
      !bus.get(g, DeckKeys.rate);
    const adapt =
      this.smart && close && !bus.get(MASTER, MasterKeys.smartFaderEnabled) && free(ag) && free(bg);
    const bothStems =
      this.smart && !!bus.get(ag, DeckKeys.hasStems) && !!bus.get(bg, DeckKeys.hasStems);
    const duration = Math.max(
      0.5,
      Math.min(seconds, left.duration - left.seconds, right.duration - right.seconds),
    );
    const clash =
      bothStems &&
      bus.get(ag, DeckKeys.stemGain3) > 0 &&
      bus.get(bg, DeckKeys.stemGain3) > 0 &&
      vocalOverlap(
        getDeckAudio(a),
        getDeckAudio(b),
        left.seconds,
        right.seconds,
        duration,
        1,
        adapt ? left.bpm / right.bpm : 1,
      );
    const bass = bothStems ? DeckKeys.stemGain1 : DeckKeys.eqLow;
    const voice = DeckKeys.stemGain3;
    const initial = [ag, bg].map((g) => ({
      bass: bus.get(g, bass),
      voice: bus.get(g, voice),
      music: bus.get(g, DeckKeys.stemGain2),
      lock: bus.get(g, DeckKeys.keylock),
    }));
    const creative =
      this.brief?.creative &&
      close &&
      duration > 3 &&
      !bus.get(ag, DeckKeys.loopEnabled) &&
      !bus.get(ag, DeckKeys.scratching);
    const mashup = creative && bothStems && compatible(getDeckTrack(a).key, getDeckTrack(b).key);
    const size = bus.get(ag, DeckKeys.beatloopSize),
      filter = bus.get(ag, DeckKeys.quickEffectSuper),
      fx = bus.get(ag, DeckKeys.quickEffectEnabled);
    let rolled = false,
      spun = false,
      misses = 0,
      resynced = false,
      abortAt = Infinity;
    this.message = [
      adapt ? 'Tempo glide' : close ? 'Beat sync' : 'Crossfade',
      bothStems ? 'bass stems' : 'bass EQ',
      mashup ? 'harmonic mashup' : clash ? 'vocal handoff' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    this.notify();
    try {
      if (adapt) {
        bus.set(ag, DeckKeys.keylock, 1);
        bus.set(bg, DeckKeys.keylock, 1);
        bus.set(bg, DeckKeys.rateRatioOverride, left.bpm / right.bpm);
        if (!bus.get(ag, DeckKeys.variableTempo) && !bus.get(bg, DeckKeys.variableTempo))
          bus.set(bg, DeckKeys.syncRequest, 1);
      } else if (close && !bus.get(MASTER, MasterKeys.smartFaderEnabled))
        bus.set(bg, DeckKeys.beatsync, 1);
      bus.set(bg, bass, 0);
      if (clash) bus.set(bg, voice, 0);
      bus.set(MASTER, MasterKeys.crossfader, side);
      bus.set(bg, DeckKeys.play, 1);
      const now = this.deps.now ?? (() => performance.now());
      const start = now();
      let bpmA = left.bpm,
        bpmB = right.bpm;
      while (this.active(session)) {
        const elapsed = now() - start;
        const x = Math.min(1, elapsed / (duration * 1000));
        if (elapsed > 200 && !bus.get(bg, DeckKeys.play) && bus.get(ag, DeckKeys.play)) {
          bus.set(MASTER, MasterKeys.crossfader, side);
          this.recovery = 'Kept outgoing deck after incoming playback stopped';
          return false;
        }
        if (adapt && elapsed > 350 && x < 0.7 && !rolled) {
          const beat = (d: number) => {
            const g = this.g(d),
              sr = bus.get(g, DeckKeys.trackSampleRate);
            return (
              ((this.timing(d).seconds - bus.get(g, DeckKeys.firstBeatFrame) / sr) *
                bus.get(g, DeckKeys.fileBpm)) /
              60
            );
          };
          misses = phaseMiss(beat(a), beat(b)) ? misses + 1 : 0;
          if (misses >= 5) {
            if (!resynced) {
              bus.set(bg, DeckKeys.syncRequest, 1);
              resynced = true;
              misses = 0;
              this.recovery = 'Re-aligned drifting entry';
            } else {
              abortAt = Math.min(abortAt, elapsed + 400);
              this.recovery = 'Shortened blend after persistent grid drift';
            }
          }
        }
        if (creative) {
          if (!fx) {
            bus.set(ag, DeckKeys.quickEffectEnabled, 1);
            bus.set(ag, DeckKeys.quickEffectSuper, 0.5 + 0.31 * Math.sin(Math.PI * x));
          }
          if (!rolled && x > 0.45 && x < 0.65) {
            bus.set(ag, DeckKeys.beatloopSize, 0.5);
            bus.set(ag, DeckKeys.beatlooprollActivate, 1);
            rolled = true;
          }
          if (rolled && x >= 0.65) bus.set(ag, DeckKeys.beatlooprollActivate, 0);
          if (!spun && x > 0.74 && x < 0.9 && this.deps.scratch) {
            spun = true;
            void this.deps.scratch(a + 1, false).catch(() => {});
          }
        }
        if (adapt) {
          // Smooth changes between measured bars. Taper correction at each
          // endpoint so the last deck lands at its own natural playback rate.
          bpmA += 0.15 * (this.timing(a).bpm - bpmA);
          bpmB += 0.15 * (this.timing(b).bpm - bpmB);
          const target = bpmA * (1 - x) + bpmB * x;
          const ratio = (bpm: number) => Math.min(1.12, Math.max(0.88, target / bpm));
          bus.set(ag, DeckKeys.rateRatioOverride, ratio(bpmA));
          bus.set(bg, DeckKeys.rateRatioOverride, ratio(bpmB));
        }
        const progress = Math.min(1, Math.max(x, 1 - (abortAt - elapsed) / 400));
        const gains = handoff(progress);
        bus.set(ag, bass, initial[0]!.bass * gains.bassOut);
        bus.set(bg, bass, initial[1]!.bass * gains.bassIn);
        if (mashup) {
          // Keep the lead over the incoming backing until the last third.
          const fade = (start: number) => Math.max(0, Math.min(1, (progress - start) * 6));
          bus.set(ag, DeckKeys.stemGain2, initial[0]!.music * (1 - fade(0.17)));
          bus.set(ag, voice, initial[0]!.voice * (1 - fade(0.56)));
          bus.set(bg, voice, initial[1]!.voice * fade(0.73));
        } else if (clash) {
          bus.set(ag, voice, initial[0]!.voice * gains.voiceOut);
          bus.set(bg, voice, initial[1]!.voice * gains.voiceIn);
        }
        bus.set(MASTER, MasterKeys.crossfader, side * (1 - 2 * progress));
        if (progress >= 1) break;
        await sleep(25);
      }
      if (this.active(session)) bus.set(ag, DeckKeys.play, 0);
      return true;
    } finally {
      if (rolled) {
        bus.set(ag, DeckKeys.beatlooprollActivate, 0);
        bus.set(ag, DeckKeys.beatloopSize, size);
      }
      if (spun) void this.deps.scratch?.(a + 1, true);
      if (creative && !fx) {
        bus.set(ag, DeckKeys.quickEffectEnabled, fx);
        bus.set(ag, DeckKeys.quickEffectSuper, filter);
      }
      [ag, bg].forEach((g, i) => {
        bus.set(g, bass, initial[i]!.bass);
        if (mashup && i === 0) bus.set(g, DeckKeys.stemGain2, initial[0]!.music);
        if (clash || mashup) bus.set(g, voice, initial[i]!.voice);
        if (adapt) {
          bus.set(g, DeckKeys.rateRatioOverride, 0);
          bus.set(g, DeckKeys.keylock, initial[i]!.lock);
        }
      });
    }
  }
  dispose() {
    this.unlink();
    this.stop();
    for (const off of this.offs) off();
  }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
