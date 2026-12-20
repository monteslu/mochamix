import type {Engine} from '@dj/audio-engine'
import {getDeckAudio} from './deck-audio.js'
import {getDeckTrack} from './deck-state.js'
/**
 * Stem-generation queue - the user clicks "Generate Stems" on a library row, this
 * decodes the track → runs WebGPU Demucs separation + AAC encode + .stem.mp4 mux
 * (@dj/stems, all in the renderer) → hands the bytes to main to write next to the
 * original and link it. One job at a time (separation is GPU-heavy). Exposes a
 * subscribable store so the row can show live progress where the button was.
 *
 * This is the headline differentiator: Mixxx only PLAYS pre-split stems; we GENERATE
 * them, which makes live mashups (vocals of A over instrumental of B) possible.
 */

import { decodeArrayBuffer } from '@dj/codec';
import { computeStemWaveforms } from './stem-thumbnail.js';
import { generateStemsInWorker, generateStemsFromFileInWorker } from '@dj/stems/generate-client';
import type { GenerateProgress } from '@dj/stems';

export interface StemStatus {
  /** Track id currently generating, or null when idle. */
  current: number | null;
  /** 0..1 progress of the current job. */
  progress: number;
  /** Short phase label for the current job. */
  phase: GenerateProgress['phase'] | null;
  /** How many jobs remain (including current). */
  remaining: number;
  /** Track ids WAITING in the queue (not the one currently generating) - so a row can
   *  tell if IT specifically is queued, vs. just "something is queued". */
  queued: Set<number>;
  /** Track ids whose stems completed this session (rows refresh to "stems ✓"). */
  done: Set<number>;
  /** Track ids that failed (so the row can show an error + allow retry). */
  failed: Set<number>;
}

type Listener = () => void;

export class StemQueue {
  /**
   * @param isAnyDeckPlaying live probe: when a deck is audibly playing at job
   * start, generation runs in GENTLE mode (GPU paced to ~50% duty + smaller
   * encode burst) so the set stays smooth; full speed when the decks are idle.
   */
  constructor(private readonly isAnyDeckPlaying: () => boolean = () => false) {}

  private queue: number[] = [];
  private running = false;
  private stopped = false;
  private status: StemStatus = {
    current: null,
    progress: 0,
    phase: null,
    remaining: 0,
    queued: new Set(),
    done: new Set(),
    failed: new Set(),
  };
  private readonly listeners = new Set<Listener>();

  getStatus(): StemStatus {
    return this.status;
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit(): void {
    this.status = {
      ...this.status,
      queued: new Set(this.queue), // the actual waiting ids
      done: new Set(this.status.done),
      failed: new Set(this.status.failed),
    };
    for (const l of this.listeners) l();
  }

  /** Queue a track for stem generation (dedup) and start if idle. */
  private live=new Map<number,{engine:Engine,d:number,position:()=>number}>()
  enqueue(id: number,source?:{engine:Engine,d:number,position:()=>number}): void {
    if (
      id === this.status.current ||
      this.queue.includes(id) ||
      this.status.done.has(id)
    ) {
      return;
    }
    if(source)this.live.set(id,source);this.status.failed.delete(id); // re-queuing a failed one clears the error
    this.queue.push(id);
    this.status.remaining = this.queue.length + (this.status.current != null ? 1 : 0);
    this.emit();
    void this.run();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped) {
        const id = this.queue.shift()!;
        this.status.current = id;
        this.status.progress = 0;
        this.status.phase = 'separating';
        this.status.remaining = this.queue.length + 1;
        this.emit();
        try {
          // First use: make sure the ~126MB stem model is downloaded, surfacing byte progress
          // so the row shows "downloading model" instead of a stuck 0% bar. No-op if cached.
          await this.ensureModelWithProgress();
          await this.generateOne(id);
          this.status.done.add(id);
        } catch (e) {
          console.error('[stems] generation failed for track', id, e);
          this.status.failed.add(id);
        }
        this.live.delete(id);await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      this.status.current = null;
      this.status.progress = 0;
      this.status.phase = null;
      this.status.remaining = 0;
      this.running = false;
      this.emit();
    }
  }

  /** Download the stem model if needed, reflecting byte progress in the queue status as a
   *  'downloading' phase. Resolves immediately (no phase change) when already cached. */
  private async ensureModelWithProgress(): Promise<void> {
    if (!window.dj?.ensureStemModel) return; // web build / no bridge → worker handles it
    let sawProgress = false;
    const off = window.dj.onStemModelProgress(({ received, total }) => {
      sawProgress = true;
      this.status.phase = 'downloading';
      this.status.progress = total > 0 ? received / total : 0;
      this.emit();
    });
    try {
      await window.dj.ensureStemModel();
    } finally {
      off();
    }
    if (sawProgress) {
      // download finished → reset to the separating phase for the actual work
      this.status.phase = 'separating';
      this.status.progress = 0;
      this.emit();
    }
  }

  private async generateOne(id: number): Promise<void> {
    const t0 = performance.now();
    console.log(`[stems] generating for track ${id} …`);
    const file = await window.dj.readTrackById(id);
    if (!file) throw new Error('track bytes unavailable');
    if (file.isStem) return; // already stems

    // Throttle UI emits: demucs fires progress very frequently and each emit()
    // re-renders the WHOLE library table (every StemCell/RowWaveform). Only emit
    // when progress moved ≥1% or the phase changed - otherwise we add main-thread
    // jank on top of the separation. (The progress bar at 1% steps is plenty.)
    let lastLogged = -1;
    let lastEmitted = -1;
    let lastPhase: GenerateProgress['phase'] | null = null;
    const onProgress = (p: GenerateProgress) => {
      this.status.progress = p.progress;
      this.status.phase = p.phase;
      const bucket = Math.floor(p.progress * 100);
      if (bucket !== lastEmitted || p.phase !== lastPhase) {
        lastEmitted = bucket;
        lastPhase = p.phase;
        this.emit();
      }
      if (p.log) console.log(`[stems] ${p.log}`);
      // log every ~10% so the console shows steady progress
      const pct = Math.floor(p.progress * 10);
      if (pct !== lastLogged) {
        lastLogged = pct;
        console.log(`[stems] ${p.phase} ${Math.round(p.progress * 100)}%`);
      }
    };

    // Preferred path: ship the ENCODED file bytes to the stems worker; ffmpeg
    // decodes there at 44.1k (the model's training rate), so decode, separation,
    // encode, and mux all stay off the main thread. Fallback (exotic container
    // ffmpeg-core can't demux, worker failure): decode here on a 44.1k
    // OfflineAudioContext like before and send PCM.
    const gentle = this.isAnyDeckPlaying();
    if (gentle) console.log('[stems] a deck is playing - generating in gentle mode (paced GPU)');

    const target=this.live.get(id)
    const a=target&&getDeckTrack(target.d).libraryId===id?getDeckAudio(target.d):null
    let live:SharedArrayBuffer|undefined
    if(target&&a&&!a.stems&&a.frames/a.sampleRate<300){
      live=new SharedArrayBuffer(12+32*(Math.ceil(a.frames*44100/a.sampleRate)+44100))
      Atomics.store(new Int32Array(live,0,3),1,Math.max(0,Math.floor(target.position()*44100)-44100))
      target.engine.progressive(target.d,live,44100)
    }
    let bytes: Uint8Array;
    try {
      bytes = await generateStemsFromFileInWorker(file.data, file.name, {
        live,title: file.name,
        gentle,
        onProgress,
      });
    } catch (e) {
      console.warn(`[stems] worker decode failed for "${file.name}" - decoding on main thread`, e);
      const ctx = new OfflineAudioContext(2, 1, 44100);
      const decoded = await decodeArrayBuffer(ctx, file.data, file.name);
      const all = new Float32Array(decoded.sampleBuffer);
      const frames = decoded.frames;
      const left = all.subarray(0, frames);
      const right = decoded.channels > 1 ? all.subarray(frames, frames * 2) : left;
      bytes = await generateStemsInWorker(
        Float32Array.from(left),
        Float32Array.from(right),
        decoded.sampleRate,
        { title: file.name, gentle, onProgress },
      );
    }

    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const path = await window.dj.saveStems(id, ab as ArrayBuffer);
    console.log(
      `[stems] done track ${id} in ${((performance.now() - t0) / 1000).toFixed(1)}s → ${path}`,
    );

    // Compute + cache the per-stem overview waveforms so the library thumbnail can
    // render the colored 4-stem wave (off the just-muxed file we already have).
    try {
      const thumbCtx = new OfflineAudioContext(2, 1, 44100);
      const sw = await computeStemWaveforms(thumbCtx, ab as ArrayBuffer);
      if (sw) await window.dj.librarySetStemWaveforms(id, sw);
    } catch (e) {
      console.warn(`[stems] stem-thumbnail compute failed for ${id}`, e);
    }
  }

  dispose(): void {
    this.stopped = true;
    this.queue = [];
    this.listeners.clear();
  }
}
