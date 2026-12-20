import {splitPcm} from './splits.js'
/**
 * RecordingService — renderer-side recording: taps the engine's master bus with
 * the codec Recorder (the sidechain worklet → SAB ring → WAV), and saves the
 * result to disk via IPC. Lives in the app (not the engine) to avoid a codec↔
 * engine circular dependency.
 */

import { Recorder, type RecordingResult } from '@dj/codec';
import type { Engine } from '@dj/audio-engine';
import { deck as deckGroup, DeckKeys, type ControlBus } from '@dj/control-bus';
import { transcodeWav, type RecordingFormat } from '@dj/stems';
import { getDeckTrack } from './deck-state.js';
import { buildCueSheet, type MixTrack } from './cue-sheet.js';

export type RecordingFileFormat = 'wav' | RecordingFormat;
const CUE_FILE_TYPE: Record<RecordingFileFormat, string> = { wav: 'WAVE', flac: 'WAVE', mp3: 'MP3', m4a: 'MP4', ogg: 'OGG' };

export class RecordingService {
  private recorder: Recorder | null = null;
  source='master'
  split=false
  private input?:AudioNode
  private sink?:AudioNode
  private recording = false;
  private startedAt = 0;
  private tracklist: MixTrack[] = [];
  private offs: Array<() => void> = [];
  /** Output format for saved recordings (Preferences > Sound Hardware). */
  format: RecordingFileFormat = 'wav';

  constructor(
    private readonly engine: Engine,
    private readonly bus?: ControlBus,
    private readonly numDecks = 2,
  ) {}

  /** Tracks that started playing during this recording (for the cue sheet). */
  tracks(): MixTrack[] {
    return [...this.tracklist];
  }

  private logTrack(d: number): void {
    const t = getDeckTrack(d);
    if (!t.title) return;
    this.tracklist.push({ title: t.title, artist: t.artist ?? '', startSec: (performance.now() - this.startedAt) / 1000 });
  }

  private watchDecks(): void {
    const bus = this.bus;
    if (!bus) return;
    for (let d = 0; d < this.numDecks; d++) {
      const g = deckGroup(d + 1);
      if (bus.get(g, DeckKeys.play) > 0.5) this.logTrack(d); // already playing at REC
      let was = bus.get(g, DeckKeys.play) > 0.5;
      this.offs.push(
        bus.connect(g, DeckKeys.play, (v) => {
          const on = v > 0.5;
          if (on && !was) this.logTrack(d);
          was = on;
        }),
      );
    }
  }

  isRecording(): boolean {
    return this.recording;
  }

  /** Start recording the master bus. Lazily creates + wires the recorder. */
  async start(): Promise<void> {
    if (this.recording) {
      return;
    }
    const ctx = this.engine.audioContext;
    const buses = this.engine.getBuses();
    if (!ctx || !buses) {
      throw new Error('engine not started');
    }
    if (!this.recorder) {
      const workletUrl = new URL('./worklets/recorder.worklet.js', document.baseURI);
      this.recorder = new Recorder(ctx, { workletUrl, bitDepth: 16 });
      const node = await this.recorder.init();
      // Tap the master bus: master → recorder (pass-through). The recorder's
      // output is a dead-end sink (not connected onward) — it only captures.
      this.sink=node;
    }
    const tap=this.source==='master'?buses.master:this.engine.inputs?.tap(this.source,true)
    if(!tap||!this.sink)throw Error('Select a recording input')
    if(this.input)this.input.disconnect(this.sink)
    tap.connect(this.sink);this.input=tap
    this.recorder.start();
    this.recording = true;
    this.startedAt = performance.now();
    this.tracklist = [];
    this.watchDecks();
  }

  /** Stop recording and return the WAV result. */
  stop(): RecordingResult {
    if (!this.recorder || !this.recording) {
      throw new Error('not recording');
    }
    const result = this.recorder.stop();
    this.recording = false;
    for (const off of this.offs) off();
    this.offs = [];
    return result;
  }

  /** Stop + save to disk via IPC. Returns the saved path (or null if canceled). */
  async stopAndSave(): Promise<string | null> {
    const result = this.stop();
    let bytes: ArrayBuffer = result.wav;
    let ext: RecordingFileFormat = this.format;
    if (ext !== 'wav') {
      try {
        const enc = await transcodeWav(result.wav, ext);
        bytes = enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength) as ArrayBuffer;
      } catch (e) {
        // never lose a mix to an encoder problem: save the WAV instead
        console.warn(`[recording] ${ext} encode failed, saving WAV:`, e);
        ext = 'wav';
      }
    }
    const cue = this.tracklist.length
      ? buildCueSheet({
          title: `MochaMix ${new Date().toLocaleString()}`,
          performer: 'MochaMix',
          fileType: CUE_FILE_TYPE[ext],
          tracks: this.tracklist,
        })
      : undefined;
    const path=await window.dj.saveRecording(bytes, ext, cue)
    if(path&&this.split&&this.tracklist.length>1){
      const parts=splitPcm(result.wav,this.tracklist.slice(1).map(t=>t.startSec))
      for(const part of parts)if(!await window.dj.saveRecording(part,'wav'))break
    }
    return path
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.recorder?.dispose();
    this.recorder = null;
    this.recording = false;
  }
}
