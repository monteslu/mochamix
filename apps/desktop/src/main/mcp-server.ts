/**
 * MochaMix MCP server: lets an agent (Claude, or Cheerion's agent loop) DJ with the real
 * engine: search the library, load decks, sync, play, ride the crossfader and EQs, perform a
 * phrase-aligned transition, and record the master to a WAV it can measure.
 *
 * It drives the renderer through the runtime the app already exposes for its e2e tests
 * (globalThis.__dj: control bus, engine, the real loadToDeck pipeline, recording), so no
 * renderer code is involved. Localhost only, streamable HTTP at /mcp (stateless).
 */

import { createServer, type Server } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { performanceTools } from '../shared/performance.js';
import { z } from 'zod';
import { planSet, type TrackRow, type LibraryDb } from '@dj/db';
import { parseMidiMapping, serializeMapping, applyLearned, emptyMapping } from '@dj/controller-host';

export interface McpDeps {
  running?: () => boolean;
  window(): BrowserWindow | null;
  query(search?: string): TrackRow[];
  recordingsDir(): string;
  /** Add a folder to the library (scan); its tracks are analyzed in the background. */
  scan(dir: string): Promise<unknown>;
  /** The library database (suggestions, set planning, playlists, crates). */
  db(): LibraryDb;
  /** Folder holding the user's custom controller mappings (.midi.xml). */
  userMappingsDir(): string;
}

/** Page-side helpers, installed once per page load (idempotent). */
const HELPERS = `
(() => {
  if (window.__mcp) return true;
  const dj = window.__dj;
  if (!dj) return false;
  const g = (n) => '[Channel' + n + ']';
  const get = (grp, k) => dj.bus.get(grp, k);
  const set = (grp, k, v) => dj.bus.set(grp, k, v);
  window.__mcp = {
    deckState(n) {
      return {
        title: dj.performance.title(n),
        loading: !!get(g(n),'loading'),
        stems: !!get(g(n),'has_stems'),
        scratching: !!get(g(n),'scratch2_enable'),
        loop: !!get(g(n),'loop_enabled'),
        slip: !!get(g(n),'slip_enabled'),
        variableTempo: !!get(g(n),'variable_tempo'),
        beatDistance: get(g(n),'beat_distance'),
        vu: get(g(n),'vu_meter'),
        peak: !!get(g(n),'peak_indicator'),
        remainingSec: +(get(g(n),'duration')*(1-get(g(n),'playposition'))).toFixed(2),
        cues: Array.from({length:36},(_,i)=>i+1).filter(i=>get(g(n),'hotcue_'+i+'_enabled')),
        loaded: get(g(n), 'track_loaded') > 0.5,
        playing: get(g(n), 'play') > 0.5,
        position: +get(g(n), 'playposition').toFixed(4),
        duration: +get(g(n), 'duration').toFixed(2),
        bpm: +get(g(n), 'bpm').toFixed(2),
        fileBpm: +get(g(n), 'file_bpm').toFixed(2),
        rate: +get(g(n), 'rate').toFixed(4),
        volume: +get(g(n), 'volume').toFixed(3),
        keylock: get(g(n), 'keylock') > 0.5,
        sync: get(g(n), 'sync_enabled') > 0.5,
        eq: { low: +get(g(n), 'filterLow').toFixed(2), mid: +get(g(n), 'filterMid').toFixed(2), high: +get(g(n), 'filterHigh').toFixed(2) },
      };
    },
    state() {
      const nd = get('[App]', 'num_decks') || 2;
      return { decks: Array.from({ length: nd }, (_, i) => this.deckState(i + 1)), crossfader: +get('[Master]', 'crossfader').toFixed(3), recording: dj.recording.isRecording() };
    },
    async load(n, trackId, path) {
      const idle = () => {
        if (n > get('[App]', 'num_decks')) throw new Error('Deck is outside the current layout');
        if (get(g(n),'play') || get(g(n),'scratch2_enable') || get(g(n),'loading'))
          throw new Error('Choose a stopped deck before loading a new track');
      };
      idle();
      await dj.engine.start();
      const f = trackId != null ? await window.dj.readTrackById(trackId) : await window.dj.readTrack(path);
      if (!f) throw new Error('track not found');
      idle();
      await dj.loadToDeck(n - 1, f, trackId ?? undefined);
      return this.deckState(n);
    },
    set(n, k, v) { set(n === 0 ? '[Master]' : g(n), k, v); return v; },
    /** Set hotcues from seconds (e.g. Cheerion's kgrd cues): seek, hotcue_N_set, restore. */
    async setCues(n, cues) {
      // Write each hotcue directly in frames (deterministic; seeking + hotcue_set raced
      // the engine under load and could quantize to the wrong beat).
      const dur = get(g(n), 'duration');
      const frames = get(g(n), 'track_samples');
      if (!(dur > 0) || !(frames > 0)) throw new Error('deck ' + n + ' has no track loaded');
      const sr = frames / dur;
      const palette = [0xff5a5a, 0xffb84d, 0x4ade80, 0x37b6ff, 0xa78bfa, 0xf472b6, 0x42d4f4, 0xf2f2ff];
      const done = [];
      for (const c of cues) {
        if (!(c.n >= 1 && c.n <= 36) || !(c.seconds >= 0 && c.seconds < dur)) continue;
        const k = 'hotcue_' + c.n + '_';
        set(g(n), k + 'position', Math.round(c.seconds * sr));
        set(g(n), k + 'type', 1);
        set(g(n), k + 'endposition', -1);
        if (!get(g(n), k + 'color')) set(g(n), k + 'color', palette[(c.n - 1) % 8]);
        set(g(n), k + 'enabled', 1);
        if (c.label) dj.setCueLabel(n - 1, c.n - 1, c.label);
        done.push({ n: c.n, seconds: c.seconds, label: c.label ?? null, set: get(g(n), k + 'enabled') > 0.5 });
      }
      return { deck: n, cues: done };
    },
    jumpCue(n, k) {
      if (!(get(g(n), 'hotcue_' + k + '_enabled') > 0.5)) throw new Error('hotcue ' + k + ' is not set on deck ' + n);
      set(g(n), 'hotcue_' + k + '_activate', 1); set(g(n), 'hotcue_' + k + '_activate', 0);
      return this.deckState(n);
    },
    pulse(n, k) { set(g(n), k, 1); setTimeout(() => set(g(n), k, 0), 50); },
    /** Animate a control linearly over ms (crossfader / EQ / volume moves). */
    ramp(grp, k, from, to, ms) {
      const t0 = performance.now();
      return new Promise((res) => {
        const step = () => {
          const x = Math.min(1, (performance.now() - t0) / ms);
          set(grp, k, from + (to - from) * x);
          if (x < 1) setTimeout(step, 20); else res(to);
        };
        step();
      });
    },
    check(a,b,bars,cue) {
      if (![1,2].includes(a) || ![1,2].includes(b) || a === b) throw new Error('Use distinct decks 1 and 2 for crossfader transitions');
      const from = this.deckState(a), to = this.deckState(b);
      const issues = [], warnings = [];
      if (!from.loaded || !to.loaded || from.loading || to.loading) issues.push('Load both decks and wait for decoding');
      if (!from.playing) issues.push('Start the outgoing deck');
      if (this.blending) issues.push('A transition is already in progress');
      if (from.scratching || to.scratching) issues.push('Release the platter first');
      if (cue && !to.cues.includes(cue)) issues.push('Hotcue ' + cue + ' is not set on deck ' + b);
      if (!from.bpm || !to.bpm) warnings.push('Tempo analysis incomplete');
      if (from.variableTempo || to.variableTempo) warnings.push('Variable tempo: monitor drift');
      if (to.volume === 0 || get(g(b),'mute')) issues.push('Incoming channel is silent');
      const seconds = bars * 240 / (from.bpm || from.fileBpm || 124);
      if (!from.loop && from.remainingSec < seconds) warnings.push('Outgoing deck may end before the blend finishes');
      if (get('[AutoDJ]','enabled')) warnings.push('Auto DJ is active');
      return { ready: !issues.length, issues, warnings, seconds, from, to };
    },
    /**
     * Two-deck blend from deck a into deck b over 'bars' bars: sync b to a, start b on
     * a's next bar line, ride the crossfader, swap the bass at the midpoint (the classic
     * house move), then stop a.
     */
    async transition(a, b, bars, record, smart, cue) {
      if (this.blending) throw new Error('A transition is already in progress');
      const check = this.check(a,b,bars,cue);
      if (!check.ready) throw new Error(check.issues.join('; '));
      this.blending = true;
      const prior = get('[Master]', 'smart_fader_enabled');
      try {
        return await this.blend(a,b,bars,record,smart,cue);
      } finally {
        this.blending = false;
        set('[Master]', 'smart_fader_enabled',prior);
      }
    },
    async blend(a, b, bars, record, smart, cue) {
      // Smart Fader (the crossfader blends tempo A -> B) owns the decks' rates while it is
      // on; a classic transition turns it off for the blend and restores it after.
      set('[Master]', 'smart_fader_enabled', smart ? 1 : 0);
      const bpm = get(g(a), 'bpm') || get(g(a), 'file_bpm') || 124;
      const barMs = (60000 / bpm) * 4;
      // A leads, B follows: explicit leader, and a real 0->1 edge on B's sync (the state is
      // persisted, so "set 1" alone may not be an edge and would not engage sync).
      set(g(a), 'sync_leader', 1);
      set(g(b), 'sync_leader', 0);
      set(g(b), 'sync_enabled', 0);
      await new Promise((r) => setTimeout(r, 30));
      set(g(b), 'sync_enabled', 1);
      this.pulse(b, 'beatsync');
      set(g(b), 'quantize', 1);
      set('[Master]', 'crossfader', a === 1 ? -1 : 1);
      if (record && !dj.recording.isRecording()) await dj.recording.start();
      set(g(b), 'filterLow', 0);
      // start the incoming track at a hotcue (Cheerion writes 'mix in' as cue 1)
      if (cue) this.jumpCue(b, cue);
      set(g(b), 'play', 1);
      const total = bars * barMs;
      const xf = this.ramp('[Master]', 'crossfader', a === 1 ? -1 : 1, a === 1 ? 1 : -1, total);
      await new Promise((r) => setTimeout(r, total / 2 - barMs / 2));
      await Promise.all([this.ramp(g(a), 'filterLow', 1, 0, barMs), this.ramp(g(b), 'filterLow', 0, 1, barMs)]);
      await xf;
      set(g(a), 'play', 0);
      set(g(a), 'filterLow', 1);
      set(g(a), 'sync_leader', 0);
      return { ...this.state(), smartFader: !!smart };
    },
    async recordStart() { await dj.engine.start(); await dj.recording.start(); return true; },
    recordStop() {
      const r = dj.recording.stop();
      const u8 = new Uint8Array(r.wav);
      let s = '';
      for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      return { b64: btoa(s), seconds: r.durationSec ?? null };
    },
  };
  return true;
})()`;

async function page<T>(deps: McpDeps, expr: string): Promise<T> {
  if (deps.running && !deps.running()) throw new Error('MCP server has stopped');
  const win = deps.window();
  if (!win || win.isDestroyed()) throw new Error('the MochaMix window is not open');
  const ok = await win.webContents.executeJavaScript(HELPERS);
  if (!ok) throw new Error('the DJ runtime is not ready yet');
  // Electron masks thrown renderer exceptions. Return the actionable message to the agent.
  const result = await win.webContents.executeJavaScript(
    `(async () => { try { return { value: await (${expr}) }; } catch (err) { return { error: String(err.message || err) }; } })()`, true,
  ) as { value: T; error?: string };
  if (result.error) throw new Error(result.error);
  return result.value;
}

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 1) }] });
async function safe(fn: () => Promise<unknown>) {
  try {
    return text(await fn());
  } catch (e) {
    return { ...text({ error: (e as Error).message }), isError: true };
  }
}

function build(deps: McpDeps): McpServer {
  const mcp = new McpServer(
    { name: 'mochamix', version: '0.1.0' },
    {
      instructions:
        'MochaMix is a DJ app (2 decks, or 4 when enabled). Read audience before picking music. Use pads list, fx catalog, sampler, stemMix, scratch and control groups to discover performance options. Typical loop: library search -> deck load -> deck play -> mix check -> mix transition {from, to, bars, record:true} -> record stop (a WAV you can measure). ' +
        'Prep: suggest {trackId} for what to play next, plan {crateId|playlistId|search, minutes} to build an ordered set (save it as a playlist or queue it to Auto DJ), autocues {deck} to mark intro/drop/break/outro, stems {trackIds} to generate stems. ' +
        'Anything else: control get/set any Mixxx-style [group],key (e.g. [EffectRack1_EffectUnit1],mix, [Sampler1],cue_gotoandplay, [AutoDJ],enabled).',
    },
  );
  for (const [name, def] of Object.entries(performanceTools)) {
    mcp.registerTool(name, { description: def.description, inputSchema: z.object(def.inputSchema).strict() },
      async (args) => safe(() => page(deps, `window.__dj.performance.${name}(${JSON.stringify(args)})`)));
  }
  mcp.registerTool('director',{description:'plan or queue a set using a brief. queue replaces Auto DJ queue. feedback reranks remaining music, rating is host feedback only. rehearse measures deck transitions without playback. reset clears remembered taste.',inputSchema:{op:z.enum(['plan','queue','feedback','rehearse','status','reset']),brief:z.object({minutes:z.number().min(1).max(720),venue:z.string().max(120),crowd:z.string().max(500),curve:z.array(z.enum(['build','steady','ease'])).min(1).max(32),creative:z.boolean().optional()}).optional(),energy:z.enum(['ease','steady','build']).optional(),rating:z.union([z.literal(1),z.literal(-1)]).optional()}},async a=>safe(()=>page(deps,'window.__dj.autodj.direct('+JSON.stringify(a)+')')))
  mcp.registerTool('liveEdit',{description:'Connect to the local Cheerion phone page with host permission. edit asks for a rendered copy of the active project. Empty decks only, or append to Auto DJ. status for progress.',inputSchema:{op:z.enum(['connect','disconnect','edit','status']),deck:z.number().int().min(1).max(2).optional(),bars:z.number().int().min(1).max(32).optional(),bpm:z.number().min(60).max(200).optional()}},async a=>safe(()=>page(deps,'window.__dj.autodj.link('+JSON.stringify(a)+')')))
  mcp.registerTool('gig',{description:'scan finished local Cheerion mixes, status of automatic discovery, or rate a song (trackId) or transition (fromId into trackId) with rating 1 or -1 and optional played bpm. Persist ratings only on explicit host feedback.',inputSchema:{op:z.enum(['scan','status','rate']),trackId:z.number().int().positive().optional(),fromId:z.number().int().positive().optional(),rating:z.union([z.literal(1),z.literal(-1)]).optional(),bpm:z.number().min(40).max(300).optional()}},async a=>safe(()=>page(deps,'window.dj.gig('+JSON.stringify(a)+')')))
  mcp.registerTool('status', { description: 'Decks (loaded, playing, position, bpm, rate, volume, keylock, sync, eq), crossfader, recording.', inputSchema: {} }, async () =>
    safe(() => page(deps, 'window.__mcp.state()')),
  );
  mcp.registerTool('prepare', {
    description: 'Preview embedded grid, cues and lyric sources by trackId. Pass the preview token for apply, undo or lyrics (source). Unload before grid changes. Changes affect the library only.',
    inputSchema: { trackId: z.number().int().positive(), op: z.enum(['preview','apply','undo','lyrics']),
      token: z.string().optional(), source: z.enum(['auto','saved','lrc','kara','tag']).optional() },
  }, async ({ trackId, ...request }) => safe(() => page(deps, `window.__dj.prepareTrack(${trackId}, ${JSON.stringify(request)})`)));
  mcp.registerTool(
    'library',
    { description: 'ops: search {text?, limit?} (id, artist, title, bpm, key, duration, plays, rating, path) | addFolder {path} (scan a folder into the library and analyze it: BPM/key/beatgrid, needed for sync)', inputSchema: { op: z.enum(['search', 'addFolder']), text: z.string().optional(), limit: z.number().optional(), path: z.string().optional() } },
    async (a) =>
      safe(async () =>
        a.op === 'addFolder'
          ? (async () => {
              const summary = await deps.scan(a.path ?? '');
              await page(deps, `window.dispatchEvent(new Event('library-prepared')), window.__dj.analysisQueue.enqueueUnanalyzed().then(() => true)`);
              return { scanned: summary, note: 'analysis runs in the background; search shows bpm once done' };
            })()
          : deps
          .query(a.text)
          .slice(0, a.limit ?? 25)
          .map((t) => ({ id: t.id, artist: t.artist, title: t.title, bpm: +t.bpm.toFixed(2), key: t.key, duration: t.duration, rating: t.rating, path: t.location, hasStems: !!t.stemPath, plays: t.timesPlayed })),
      ),
  );
  mcp.registerTool(
    'deck',
    {
      description: 'ops (deck 1-4; 3/4 when the 4-deck layout is on): load {trackId|path} | cues {cues:[{n 1-36, seconds, label?}]} (set hotcues, e.g. Cheerion kgrd cues) | cue {cue} (jump to hotcue) | play | pause | start (jump to the start) | seek {position 0..1} | sync (match tempo+phase to the other deck) | syncLock {on} | rate {value -1..1} | volume {value 0..1} | keylock {on} | eq {low?, mid?, high?} (Mixxx scale: 1 = unity, 0 = kill, up to 4)',
      inputSchema: {
        op: z.enum(['load', 'play', 'pause', 'start', 'seek', 'sync', 'syncLock', 'rate', 'volume', 'keylock', 'eq', 'cues', 'cue']),
        cues: z.array(z.object({ n: z.number(), seconds: z.number(), label: z.string().optional() })).optional(),
        cue: z.number().int().min(1).max(36).optional(),
        deck: z.number().int().min(1).max(4),
        trackId: z.number().optional(),
        path: z.string().optional(),
        position: z.number().optional(),
        value: z.number().optional(),
        on: z.boolean().optional(),
        low: z.number().optional(),
        mid: z.number().optional(),
        high: z.number().optional(),
      },
    },
    async (a) =>
      safe(async () => {
        const n = a.deck;
        const js = (s: string) => page(deps, s);
        switch (a.op) {
          case 'load': {
            // a path that is in the library loads by id, so its analysis (bpm, beatgrid) comes along
            const id = a.trackId ?? (a.path ? deps.query().find((t) => t.location === a.path)?.id : undefined);
            return js(`window.__mcp.load(${n}, ${id ?? 'null'}, ${JSON.stringify(id ? null : (a.path ?? null))})`);
          }
          case 'play':
            return js(`window.__mcp.set(${n}, 'play', 1) && window.__mcp.deckState(${n})`);
          case 'pause':
            return js(`(window.__mcp.set(${n}, 'play', 0), window.__mcp.deckState(${n}))`);
          case 'start':
            return js(`(window.__mcp.set(${n}, 'playposition', 0), window.__mcp.deckState(${n}))`);
          case 'seek':
            return js(`(window.__mcp.set(${n}, 'playposition', ${Number(a.position ?? 0)}), window.__mcp.deckState(${n}))`);
          case 'sync':
            return js(`(window.__mcp.set(${n}, 'sync_leader', 0), window.__mcp.pulse(${n}, 'beatsync'), window.__mcp.deckState(${n}))`);
          case 'syncLock':
            return js(`(window.__mcp.set(${n}, 'sync_leader', 0), window.__mcp.set(${n}, 'sync_enabled', 0), window.__mcp.set(${n}, 'sync_enabled', ${a.on === false ? 0 : 1}), window.__mcp.deckState(${n}))`);
          case 'rate':
            return js(`(window.__mcp.set(${n}, 'rate', ${Number(a.value ?? 0)}), window.__mcp.deckState(${n}))`);
          case 'volume':
            return js(`(window.__mcp.set(${n}, 'volume', ${Number(a.value ?? 1)}), window.__mcp.deckState(${n}))`);
          case 'keylock':
            return js(`(window.__mcp.set(${n}, 'keylock', ${a.on === false ? 0 : 1}), window.__mcp.deckState(${n}))`);
          case 'cues':
            return js(`window.__mcp.setCues(${n}, ${JSON.stringify(a.cues ?? [])})`);
          case 'cue':
            return js(`window.__mcp.jumpCue(${n}, ${Number(a.cue ?? 1)})`);
          case 'eq': {
            const parts = (['low', 'mid', 'high'] as const).filter((k) => typeof a[k] === 'number').map((k) => `window.__mcp.set(${n}, 'filter${k[0]!.toUpperCase()}${k.slice(1)}', ${Number(a[k])})`);
            return js(`(${parts.join(', ') || '0'}, window.__mcp.deckState(${n}))`);
          }
        }
      }),
  );
  mcp.registerTool(
    'mix',
    {
      description: 'ops: crossfader {value -1 (deck 1) .. 1 (deck 2)} | fade {to, seconds} | check {from,to,bars?,cue?} (read-only readiness, warnings and deck states) | transition {from, to, bars?, record?} (sync, ride the crossfader, swap the bass at the midpoint, stop the old deck; record:true records it; smartFader:true lets MochaMix\'s Smart Fader blend the tempo A->B instead of a classic synced blend; cue:N starts the incoming deck at hotcue N) | set {tracks:[{trackId|path, cue?, cues?}], bars?, playBars?, record?} (quick-mix a planned set: each track starts at its mix-in cue, plays playBars bars, then blends into the next; record:true saves the whole set)',
      inputSchema: {
        op: z.enum(['crossfader', 'fade', 'check', 'transition', 'set']),
        value: z.number().optional(),
        to: z.number().optional(),
        seconds: z.number().optional(),
        from: z.number().optional(),
        bars: z.number().positive().max(128).optional(),
        record: z.boolean().optional(),
        smartFader: z.boolean().optional(),
        cue: z.number().int().min(1).max(36).optional(),
        playBars: z.number().optional(),
        tracks: z.array(z.object({ trackId: z.number().optional(), path: z.string().optional(), cue: z.number().int().min(1).max(36).optional(), cues: z.array(z.object({ n: z.number(), seconds: z.number(), label: z.string().optional() })).optional() })).optional(),
      },
    },
    async (a) =>
      safe(async () => {
        if (a.op === 'crossfader') return page(deps, `(window.__mcp.set(0, 'crossfader', ${Number(a.value ?? 0)}), window.__mcp.state())`);
        if (a.op === 'fade') return page(deps, `window.__mcp.ramp('[Master]', 'crossfader', window.__dj.bus.get('[Master]', 'crossfader'), ${Number(a.to ?? 0)}, ${Number(a.seconds ?? 8) * 1000}).then(() => window.__mcp.state())`);
        const from = a.from ?? 1;
        const to = (a.to as number | undefined) ?? (from === 1 ? 2 : 1);
        if (a.op === 'check') return page(deps, `window.__mcp.check(${from}, ${to}, ${a.bars ?? 16}, ${a.cue ?? 0})`);
        if (a.op === 'set') {
          // Quick-mix a planned set: each track starts at its mix-in cue, plays playBars, then
          // blends into the next on the other deck. Returns each transition's state.
          const list = a.tracks ?? [];
          if (list.length < 2) throw new Error('set needs at least 2 tracks');
          const idOf = (t: { trackId?: number; path?: string }) => t.trackId ?? (t.path ? deps.query().find((x) => x.location === t.path)?.id : undefined);
          const loadInto = async (deck: number, t: { trackId?: number; path?: string; cue?: number; cues?: unknown[] }) => {
            const id = idOf(t);
            await page(deps, `window.__mcp.load(${deck}, ${id ?? 'null'}, ${JSON.stringify(id ? null : (t.path ?? null))})`);
            if (t.cues?.length) await page(deps, `window.__mcp.setCues(${deck}, ${JSON.stringify(t.cues)})`);
            const cues = await page<number[]>(deps, `window.__mcp.deckState(${deck}).cues`);
            const cue = t.cue;
            if (cue && !cues.includes(cue)) throw new Error('Requested cue is missing on deck ' + deck);
            return cue ?? (cues.includes(1) ? 1 : 0);
          };
          const bars = Number(a.bars ?? 16);
          const playBars = Number(a.playBars ?? 32);
          const log: unknown[] = [];
          const firstCue = await loadInto(1, list[0]!);
          if (a.record) await page(deps, 'window.__mcp.recordStart()');
          await page(deps, `(window.__mcp.set(0, 'crossfader', -1), (${firstCue} && window.__mcp.jumpCue(1, ${firstCue})), window.__mcp.set(1, 'play', 1))`);
          let deck = 1;
          for (let i = 1; i < list.length; i++) {
            const other = deck === 1 ? 2 : 1;
            const cue = await loadInto(other, list[i]!);
            const bpm = await page<number>(deps, `window.__dj.bus.get('[Channel${deck}]', 'bpm') || 124`);
            await new Promise((r) => setTimeout(r, (playBars * 4 * 60000) / bpm));
            log.push(await page(deps, `window.__mcp.transition(${deck}, ${other}, ${bars}, false, false, ${cue})`));
            deck = other;
          }
          const bpm = await page<number>(deps, `window.__dj.bus.get('[Channel${deck}]', 'bpm') || 124`);
          await new Promise((r) => setTimeout(r, (Math.min(playBars, 16) * 4 * 60000) / bpm));
          await page(deps, `window.__mcp.set(${deck}, 'play', 0)`);
          let recording: string | null = null;
          if (a.record) {
            const r = await page<{ b64: string }>(deps, 'window.__mcp.recordStop()');
            const dir = deps.recordingsDir();
            const { mkdirSync, writeFileSync } = await import('node:fs');
            mkdirSync(dir, { recursive: true });
            recording = join(dir, `mcp-set-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`);
            writeFileSync(recording, Buffer.from(r.b64, 'base64'));
          }
          return { transitions: log.length, recording, log };
        }
        return page(deps, `window.__mcp.transition(${from}, ${to}, ${Number(a.bars ?? 16)}, ${a.record ? 'true' : 'false'}, ${a.smartFader ? 'true' : 'false'}, ${Number(a.cue ?? 0)})`);
      }),
  );
  mcp.registerTool(
    'control',
    {
      description:
        'Generic access to every control on the bus (Mixxx names). ops: groups (discover all groups) | describe {group,filter?} (ranges, defaults and current values) | pulse {group,key} | reset {group,key} | get {group, key} | set {group, key, value} | list {group} (keys + values in a group, e.g. "[Channel1]", "[Master]", "[EffectRack1_EffectUnit1]", "[Sampler1]", "[AutoDJ]").',
      inputSchema: { op: z.enum(['get', 'set', 'list','groups','describe','pulse','reset']), group: z.string().optional(), filter: z.string().optional(), key: z.string().optional(), value: z.number().optional() },
    },
    async (a) =>
      safe(async () => {
        if (a.op === 'groups') return page(deps, 'Array.from(new Set(window.__dj.bus.registry().map(c=>c.group)))');
        if (!a.group) throw new Error('group is required');
        const g = JSON.stringify(a.group);
        if (a.op === 'describe') return page(deps, `window.__dj.bus.registry().filter(c=>c.group===${g} && c.key.toLowerCase().includes(${JSON.stringify(a.filter?.toLowerCase() ?? '')})).map(c=>({...c,value:window.__dj.bus.get(c.group,c.key)}))`);
        if (a.op === 'list')
          return page(deps, `window.__dj.bus.list ? window.__dj.bus.list(${g}) : null`);
        if (!a.key) throw new Error('key is required');
        const k = JSON.stringify(a.key);
        const known = await page<boolean>(deps, `!!window.__dj.bus.registration(${g}, ${k})`);
        if (!known) throw new Error(`unknown control ${a.group},${a.key}`);
        if (a.op === 'pulse') await page(deps, `window.__mcp.pulse(${g}, ${k})`);
        if (a.op === 'reset') await page(deps, `window.__dj.bus.reset(${g}, ${k})`);
        if (a.op === 'set' && a.value === undefined) throw new Error('value is required');
        if (a.op === 'set') await page(deps, `window.__dj.bus.set(${g}, ${k}, ${Number(a.value ?? 0)})`);
        return { group: a.group, key: a.key, value: await page(deps, `window.__dj.bus.get(${g}, ${k})`) };
      }),
  );
  mcp.registerTool(
    'suggest',
    { description: 'What to play after a track: ranked by harmonic key, tempo (half/double aware), what this DJ has played after it before, genre, rating. {trackId, limit?}', inputSchema: { trackId: z.number(), limit: z.number().optional() } },
    async (a) =>
      safe(async () =>
        deps
          .db()
          .suggestNext(a.trackId, a.limit ?? 15)
          .map((s) => ({ id: s.track.id, artist: s.track.artist, title: s.track.title, bpm: +s.track.bpm.toFixed(2), key: s.track.key, score: +s.score.toFixed(3), why: s.why })),
      ),
  );
  mcp.registerTool(
    'plan',
    {
      description:
        'Build an ordered set (harmonic chain, gently rising tempo) from a crate, playlist or search. {crateId? | playlistId? | search?, minutes?, maxTracks?, startTrackId?, saveAs? (playlist name), queueAutoDj?}',
      inputSchema: {
        crateId: z.number().optional(),
        playlistId: z.number().optional(),
        search: z.string().optional(),
        minutes: z.number().optional(),
        maxTracks: z.number().optional(),
        startTrackId: z.number().optional(),
        saveAs: z.string().optional(),
        queueAutoDj: z.boolean().optional(),
      },
    },
    async (a) =>
      safe(async () => {
        const db = deps.db();
        const pool =
          a.crateId != null ? db.crateTracks(a.crateId) : a.playlistId != null ? db.playlistTracks(a.playlistId) : db.queryTracks({ search: a.search ?? '' });
        const set = planSet(pool, (id) => db.playedAfter(id), { startId: a.startTrackId, maxTracks: a.maxTracks, maxMinutes: a.minutes });
        let playlistId: number | null = null;
        if (a.saveAs) {
          playlistId = db.createPlaylist(a.saveAs);
          for (const t of set) db.addToPlaylist(playlistId, t.id);
        }
        if (a.queueAutoDj) await page(deps, `window.__dj.autodj.add(${JSON.stringify(set.map((t) => t.id))})`);
        return {
          playlistId,
          minutes: +(set.reduce((m, t) => m + (t.duration ?? 0), 0) / 60).toFixed(1),
          tracks: set.map((t) => ({ id: t.id, artist: t.artist, title: t.title, bpm: +t.bpm.toFixed(1), key: t.key })),
        };
      }),
  );
  mcp.registerTool(
    'autodj',
    { description: 'Auto DJ. ops: queue (list) | replace {trackIds} | shuffle | add {trackIds} | clear | start | stop | fadeNow | skip', inputSchema: { op: z.enum(['queue', 'replace', 'shuffle', 'add', 'clear', 'start', 'stop', 'fadeNow', 'skip']), trackIds: z.array(z.number()).optional() } },
    async (a) =>
      safe(async () => {
        if (a.op === 'replace' && !a.trackIds?.length) throw new Error('Supply trackIds or use clear');
        const act: Record<string, string> = {
          replace: `window.__dj.autodj.setQueue(${JSON.stringify(a.trackIds ?? [])})`,
          shuffle: 'window.__dj.autodj.shuffle()',
          add: `window.__dj.autodj.add(${JSON.stringify(a.trackIds ?? [])})`,
          clear: 'window.__dj.autodj.setQueue([])',
          start: "window.__dj.bus.set('[AutoDJ]', 'enabled', 1)",
          stop: "window.__dj.bus.set('[AutoDJ]', 'enabled', 0)",
          fadeNow: "window.__dj.bus.set('[AutoDJ]', 'fade_now', 1)",
          skip: "window.__dj.bus.set('[AutoDJ]', 'skip_next', 1)",
        };
        if (act[a.op]) await page(deps, act[a.op]!);
        return { queue: await page(deps, 'window.__dj.autodj.queue'), enabled: await page(deps, "window.__dj.bus.get('[AutoDJ]', 'enabled') > 0.5") };
      }),
  );
  mcp.registerTool(
    'autocues',
    { description: 'Phrase-analyze the track on a deck and write Intro / Vocal in / Drop / Break / Outro hot cues into its empty slots. {deck}', inputSchema: { deck: z.number().int().min(1).max(4) } },
    async (a) => safe(() => page(deps, `window.__dj.autoCues(${a.deck - 1})`)),
  );
  mcp.registerTool('stemStatus', {
    description: 'Read stem generation progress, waiting, completed and failed track IDs for this session.',
    inputSchema: {},
  }, async () => safe(() => page(deps, `(() => {
    const s = window.__dj.stemQueue.getStatus();
    return {...s, queued: [...s.queued], done: [...s.done], failed: [...s.failed]};
  })()`)));
  mcp.registerTool(
    'stems',
    { description: 'Queue stem generation (drums/bass/other/vocals .stem.mp4) for library tracks, on this machine\'s GPU. {trackIds}', inputSchema: { trackIds: z.array(z.number()) } },
    async (a) =>
      safe(async () => {
        await page(deps, `(async () => { await window.__dj.engine.start(); for (const id of ${JSON.stringify(a.trackIds)}) window.__dj.stemQueue.enqueue(id); return true; })()`);
        return { queued: a.trackIds.length };
      }),
  );
  mcp.registerTool(
    'lists',
    { description: 'Playlists and crates. ops: history (use session id as playlistId for tracks) | list | tracks {playlistId|crateId} | createPlaylist {name, trackIds?} | createCrate {name, trackIds?}', inputSchema: { op: z.enum(['list', 'history', 'tracks', 'createPlaylist', 'createCrate']), name: z.string().optional(), playlistId: z.number().optional(), crateId: z.number().optional(), trackIds: z.array(z.number()).optional() } },
    async (a) =>
      safe(async () => {
        const db = deps.db();
        const brief = (rows: TrackRow[]) => rows.map((t) => ({ id: t.id, artist: t.artist, title: t.title, bpm: +t.bpm.toFixed(1), key: t.key }));
        if (a.op === 'history') return db.listHistory();
        if (a.op === 'list') return { playlists: db.listPlaylists(), crates: db.listCrates() };
        if (a.op === 'tracks') return brief(a.crateId != null ? db.crateTracks(a.crateId) : db.playlistTracks(a.playlistId ?? -1));
        if (a.op === 'createPlaylist') {
          const id = db.createPlaylist(a.name ?? 'MCP playlist');
          for (const t of a.trackIds ?? []) db.addToPlaylist(id, t);
          return { playlistId: id };
        }
        const id = db.createCrate(a.name ?? 'MCP crate');
        for (const t of a.trackIds ?? []) db.addToCrate(id, t);
        return { crateId: id };
      }),
  );
  mcp.registerTool(
    'mapping',
    {
      description:
        'Controller mappings, for natural-language requests like "make pad 8 an echo out on deck 1". ops: learn (waits up to 15 s for the user to press/move a control; returns status/midino/kind) | bind {status, midino, group, key, kind: button|knob, file?} (adds the binding to a custom Mixxx .midi.xml, default "agent.custom.midi.xml"; buttons get an LED output) | list (custom mappings). Load a custom mapping from Preferences > Controllers.',
      inputSchema: {
        op: z.enum(['learn', 'bind', 'list']),
        status: z.number().optional(),
        midino: z.number().optional(),
        group: z.string().optional(),
        key: z.string().optional(),
        kind: z.enum(['button', 'knob']).optional(),
        file: z.string().optional(),
      },
    },
    async (a) =>
      safe(async () => {
        const dir = deps.userMappingsDir();
        if (a.op === 'list') {
          const { readdir } = await import('node:fs/promises');
          return (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.midi.xml'));
        }
        if (a.op === 'learn') {
          return page(
            deps,
            `window.__dj.controllers.learnNext(15000).then((r) => { const m = r.messages[0]; return { device: r.device, status: m.status, midino: m.midino, kind: r.messages.every((x) => x.value === 0 || x.value === 127) || (m.status & 0xf0) === 0x90 ? 'button' : 'knob' }; })`,
          );
        }
        if (a.status == null || a.midino == null || !a.group || !a.key) throw new Error('bind needs status, midino, group, key');
        const file = (a.file ?? 'agent.custom.midi.xml').replace(/[^\w.-]/g, '_');
        const { readFile: rf, writeFile: wf, mkdir: mk } = await import('node:fs/promises');
        await mk(dir, { recursive: true });
        const path = join(dir, file.endsWith('.midi.xml') ? file : `${file}.midi.xml`);
        const existing = await rf(path, 'utf8').catch(() => null);
        const base = existing ? parseMidiMapping(existing) : emptyMapping('Agent mapping');
        const next = applyLearned(base, { status: a.status, midino: a.midino }, { group: a.group, key: a.key }, a.kind ?? 'button');
        await wf(path, serializeMapping(next), 'utf8');
        return { file: path, controls: next.controls.length };
      }),
  );
  mcp.registerTool(
    'record',
    { description: 'ops: start (record the master) | stop (saves a WAV in MochaMix Recordings and returns its path)', inputSchema: { op: z.enum(['start', 'stop']) } },
    async (a) =>
      safe(async () => {
        if (a.op === 'start') return { recording: await page(deps, 'window.__mcp.recordStart()') };
        const r = await page<{ b64: string; seconds: number | null }>(deps, 'window.__mcp.recordStop()');
        const dir = deps.recordingsDir();
        await mkdir(dir, { recursive: true });
        const file = join(dir, `mcp-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.wav`);
        await writeFile(file, Buffer.from(r.b64, 'base64'));
        return { file, seconds: r.seconds };
      }),
  );
  return mcp;
}

/** Start at http://127.0.0.1:<port>/mcp (default 47820, MOCHAMIX_MCP_PORT). */
export function startMcpServer(deps: McpDeps, port = Number(process.env.MOCHAMIX_MCP_PORT ?? 47820)): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.method !== 'POST') {
      res.writeHead(req.url === '/mcp' ? 405 : 404).end();
      return;
    }
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(req.headers.host ?? '')) {
      res.writeHead(403).end('invalid host');
      return;
    }
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.writeHead(403).end('forbidden origin');
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 1024 * 1024) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(c as Buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400).end('bad json');
      return;
    }
    const mcp = build({ ...deps, running: () => server.listening });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${port}/mcp` }));
  });
}
