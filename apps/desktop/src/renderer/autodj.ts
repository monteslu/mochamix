import {save,sections,scopeIds,saved,marks,matches,pair,type Rule} from './preparation.js'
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
  library: () => Promise<Candidate[]>;
  radar: (seed: number) => Promise<Array<{ track: Candidate; score: number }>>;

  bus: ControlBus;
  /** Load library track `id` onto deck `d` (resolves when it is on the deck). */
  load: (d: number, id: number) => Promise<void>;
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
  private async select(seed: number | null,exclude:number[]=[] ) {
    const [tracks, ranked] = await Promise.all([
      this.deps.library(),
      seed === null ? [] : this.deps.radar(seed),
    ]);
    const rule=saved<Rule|null>('source',null)
    const ids=await scopeIds(rule)
    const pool=rule?tracks.filter(t=>t.id===seed||matches(t,rule)&&(!ids||ids.has(t.id))):tracks
    const choose=(heard:Set<number>)=>pickTrack(
      pool,
      seed,
      heard,
      this.energy,
      this.favorite,
      new Map(ranked.map((r) => [r.track.id, r.score])),
    );
    const pick=choose(new Set([...this.heard,...exclude]))
    if(pick)return pick
    if(saved('repeat',false)){
     const again=choose(new Set(exclude))
     if(again){this.heard.clear();return again}
    }
    const track=tracks.find(t=>t.id===saved('reserve',0)&&t.id!==seed&&!exclude.includes(t.id))
    return track?{track,why:['Reserve']}:null
  }
  private async prepare(d: number, session: number): Promise<number | undefined> {
    let failures = 0;
    const bus = this.deps.bus;
    while (this.active(session)) {
      const rev = this.revision;
      const seed = d === this.outDeck ? null : getDeckTrack(this.outDeck).libraryId;
      const threshold=saved('refill',0)
      if(this.smart&&threshold>0&&this.queue.length<threshold&&!this.suggestion){
        const next=await this.select(this.queue.at(-1)??seed,this.queue)
        if(!this.active(session))return
        if(rev!==this.revision)continue
        if(next){this.queue.push(next.track.id);this.deps.save(this.queue);this.notify();continue}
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
      if(this.smart&&!marks(d).length&&typeof localStorage!=='undefined'){
        const labels=sections(bus,d)
        if(labels.length)save('marks/'+id,labels)
      }
      return id;
    }
  }
  private consume(id: number) {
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
    const plan=pair(this.outDeck,this.inDeck())
    const limit=saved('limit',0)
    if(plan)at=Math.min(dur-plan.seconds,plan.out)
    else if(this.smart)at=Math.min(at,marks(this.outDeck).find(x=>x.label==='Outro')?.at??at)
    if(limit>0)at=Math.min(at,limit)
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
      const plan=pair(a,b)
      const seconds = plan?.seconds??bus.get(AUTODJ, AutoDjKeys.transition);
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
      const intro = bus.get(bg, MarkerKeys.introStartPosition);
      const frames = bus.get(bg, DeckKeys.trackSamples);
      const skip = bus.get(AUTODJ, AutoDjKeys.mode) === 2;
      bus.set(bg, DeckKeys.playPosition, plan?plan.into/bus.get(bg,DeckKeys.duration):skip && intro > 0 && frames > 0 ? intro / frames : this.smart?(marks(b).find(m=>m.label==="Intro")?.at??0)/bus.get(bg,DeckKeys.duration):0);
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
        this.consume(id);
        await this.blend(session, a, b, seconds);
      }
      if (!this.active(session)) return;
      this.outDeck = b;
      this.mixing = false;
      this.message = '';
      this.notify();
      await this.prepare(a, session);
    });
  }

  private async blend(session: number, a: number, b: number, seconds: number) {
    const { bus } = this.deps;
    const ag = this.g(a),
      bg = this.g(b);
    const left = this.timing(a),
      right = this.timing(b);
    const side = a === 0 ? -1 : 1;
    const close = pair(a,b)?.strategy!=="natural" && left.bpm > 0 && right.bpm > 0 && Math.abs(left.bpm / right.bpm - 1) < 0.1;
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
      lock: bus.get(g, DeckKeys.keylock),
    }));
    this.message = [
      adapt ? 'Tempo glide' : close ? 'Beat sync' : 'Crossfade',
      bothStems ? 'bass stems' : 'bass EQ',
      clash ? 'vocal handoff' : '',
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
        const x = Math.min(1, (now() - start) / (duration * 1000));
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
        const gains = handoff(x);
        bus.set(ag, bass, initial[0]!.bass * gains.bassOut);
        bus.set(bg, bass, initial[1]!.bass * gains.bassIn);
        if (clash) {
          bus.set(ag, voice, initial[0]!.voice * gains.voiceOut);
          bus.set(bg, voice, initial[1]!.voice * gains.voiceIn);
        }
        bus.set(MASTER, MasterKeys.crossfader, side * (1 - 2 * x));
        if (x >= 1) break;
        await sleep(25);
      }
      if (this.active(session)) bus.set(ag, DeckKeys.play, 0);
    } finally {
      [ag, bg].forEach((g, i) => {
        bus.set(g, bass, initial[i]!.bass);
        if (clash) bus.set(g, voice, initial[i]!.voice);
        if (adapt) {
          bus.set(g, DeckKeys.rateRatioOverride, 0);
          bus.set(g, DeckKeys.keylock, initial[i]!.lock);
        }
      });
    }
  }
  dispose() {
    this.stop();
    for (const off of this.offs) off();
  }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
