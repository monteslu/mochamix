import { createPerformance } from './agent-performance.js';
/**
 * The renderer's DJ runtime context: builds the control bus (with SAB) + the
 * audio Engine, and exposes them + a `useControl` hook to the React tree. This is
 * the renderer-side wiring of the spine (03-architecture.md §1).
 *
 * The control bus is the single source of truth; React components bind to it via
 * useControl (the analog of a Mixxx skin <Connection> / QmlControlProxy).
 */

import { prepareTrack } from './prepare-track.js';
import { initCuePersistence, cuePersistence } from './cue-persistence.js';
import { KeyboardService } from './keyboard-service.js';
import { AutoDj } from './autodj.js';
import { BroadcastService } from './broadcast-service.js';
import { MidiClock } from './midi-clock.js';
import { LightingMidi } from './lighting-midi.js';
import { LinkService } from './link-service.js';
import { VinylService } from './vinyl-service.js';
import { applyAutoCues } from './auto-cues.js';
import { applyLatencyPreference, restoreRouting, restoreInputs } from './audio-routing.js';
import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  useCallback,
  type ReactNode,
} from 'react';
import { ControlBus, standardControls, deck, DeckKeys, type Group, type Key } from '@dj/control-bus';
import { Engine } from '@dj/audio-engine';
import { AnalysisService } from './analysis-service.js';
import { AnalysisQueue } from './analysis-queue.js';
import { StemQueue } from './stem-queue.js';
import { StemThumbnailBackfill } from './stem-thumbnail-backfill.js';
import { startPerfMonitor } from './perf-monitor.js';
import { onFrame } from './frame-loop.js';
import { ControllerService } from './controller-service.js';
import { RecordingService } from './recording-service.js';
import { OutputEmitter } from './output-emitter.js';
import { BpmControl } from './bpm-control.js';
import { RecordingControl } from './recording-control.js';
import { loadTrackToDeck } from './track-loader.js';

export { NUM_DECKS } from './deck-count.js';
import { NUM_DECKS } from './deck-count.js';
// 2 decks each carry 36 hotcues × 6 keys + loops + beatloops, so the surface is
// large. 2048 Float64 slots = 16KB; trivially cheap, with ample headroom.
const SAB_CAPACITY = 4096;

export interface DjRuntime {
  bus: ControlBus;
  engine: Engine;
  analysis: AnalysisService;
  analysisQueue: AnalysisQueue;
  stemQueue: StemQueue;
  stemThumbnails: StemThumbnailBackfill;
  controllers: ControllerService;
  recording: RecordingService;
  outputEmitter: OutputEmitter;
  bpmControl: BpmControl;
  recordingControl: RecordingControl;
  keyboard: KeyboardService;
  autodj: AutoDj;
  broadcast: BroadcastService;
  setMidiClockOutput: (name: string) => void;
  setLightingOutput: (name: string) => void;
  link: LinkService;
  vinyl: VinylService;
  /** True once the AudioContext has been started (needs a user gesture). */
  started: boolean;
  start: () => Promise<void>;
}

const DjContext = createContext<DjRuntime | null>(null);

function buildRuntime(): {
  bus: ControlBus;
  engine: Engine;
  analysis: AnalysisService;
  analysisQueue: AnalysisQueue;
  stemQueue: StemQueue;
  stemThumbnails: StemThumbnailBackfill;
  controllers: ControllerService;
  recording: RecordingService;
  outputEmitter: OutputEmitter;
  bpmControl: BpmControl;
  recordingControl: RecordingControl;
  keyboard: KeyboardService;
  autodj: AutoDj;
  broadcast: BroadcastService;
  setMidiClockOutput: (name: string) => void;
  setLightingOutput: (name: string) => void;
  link: LinkService;
  vinyl: VinylService;
} {
  // Persist `persist:true` controls (keylock, smart fader, crossfader curve, etc.)
  // to localStorage so they survive restarts.
  const PERSIST_KEY = 'dj-controls';
  let persisted: Record<string, number> = {};
  try {
    persisted = JSON.parse(localStorage.getItem(PERSIST_KEY) ?? '{}');
  } catch {
    persisted = {};
  }
  const bus = new ControlBus({
    sab: { capacity: SAB_CAPACITY },
    persistedValues: persisted,
    onPersist: (id, value) => {
      persisted[id] = value;
      try {
        localStorage.setItem(PERSIST_KEY, JSON.stringify(persisted));
      } catch {
        /* quota / unavailable */
      }
    },
  });
  bus.defineAll(standardControls(NUM_DECKS));

  // Diagnostic: log what persisted across restart, so a "my toggle didn't stick" report
  // is self-evidencing (was it absent from storage = write bug, or present but the deck
  // shows it off = a display/apply bug). Keylock + smart fader are the usual suspects.
  try {
    const keys = Object.keys(persisted);
    console.log(
      `[persist] restored ${keys.length} control(s) from localStorage` +
        (keys.length
          ? ` — keylock=${persisted['[Channel1],keylock'] ?? '·'}/${persisted['[Channel2],keylock'] ?? '·'}` +
            ` smart_fader=${persisted['[Master],smart_fader_enabled'] ?? '·'}`
          : ' (none — first run or storage was cleared)'),
    );
  } catch {
    /* logging only */
  }

  // The worklet is built separately (vite.worklet.config.ts) to a stable path
  // next to index.html, because Vite's asset handling can't bundle a .ts worklet.
  // Resolve it relative to the current document so file:// loading works.
  const workletUrl = new URL('./worklets/engine.worklet.js', document.baseURI);

  const engine = new Engine({ bus, numDecks: NUM_DECKS, workletUrl });
  // Hotcues / saved loops / main cue / intro-outro persist per library track.
  initCuePersistence(bus, NUM_DECKS, {
    get: (id) => window.dj.libraryGetCues(id),
    set: (id, cues) => window.dj.librarySetCues(id, cues),
  });
  const analysis = new AnalysisService();
  const analysisQueue = new AnalysisQueue(engine, analysis);
  const stemQueue = new StemQueue(() =>
    Array.from({ length: NUM_DECKS }, (_, i) => i + 1).some((n) => bus.get(deck(n), DeckKeys.play) > 0.5),
  );
  const stemThumbnails = new StemThumbnailBackfill(engine);
  const controllers = new ControllerService(bus);
  const recording = new RecordingService(engine, bus, NUM_DECKS);
  void window.dj?.settingsGet?.('recordingFormat').then((f) => {
    if (f === 'flac' || f === 'mp3' || f === 'm4a' || f === 'ogg' || f === 'wav') recording.format = f;
  });
  const outputEmitter = new OutputEmitter(engine, bus, NUM_DECKS);
  // BPM editing (Double/Halve/set/lock) → persists each edit to the library row.
  const bpmControl = new BpmControl({
    bus,
    numDecks: NUM_DECKS,
    persist: (libraryId, bpm, locked, firstBeatFrame) => {
      void window.dj?.librarySetAnalysis?.(libraryId, {
        bpm,
        bpmLocked: locked ? 1 : 0,
        ...(firstBeatFrame !== undefined ? { firstBeatFrame } : {}),
      });
    },
  });
  // [Recording] bus controls → RecordingService (controller REC button + UI share state).
  const recordingControl = new RecordingControl({
    bus,
    start: () => recording.start(),
    stopAndSave: () => recording.stopAndSave(),
    isRecording: () => recording.isRecording(),
    ensureStarted: () => engine.start(),
  });
  // Computer keyboard → bus (Mixxx .kbd.cfg). User mapping + on/off from settings.
  const keyboard = new KeyboardService(bus);
  void window.dj?.settingsGet?.('keyboardMapping').then((cfg) => {
    if (cfg) keyboard.setMapping(cfg);
  });
  void window.dj?.settingsGet?.('keyboardEnabled').then((v) => {
    keyboard.enabled = v !== '0';
  });
  // Auto DJ: loads library tracks itself (starts audio on first use).
  const performanceTools=createPerformance(bus,engine)
  const autodj = new AutoDj({
    scratch:(deck,stop)=>performanceTools.scratch({deck,op:stop?'stop':'baby',strokeMs:85,slip:true}),
    library: () => window.dj.libraryQuery({ limit: 100000 }),
    radar: (seed) => window.dj.librarySuggest(seed, 100),
    bus,
    load: async (d, id,accept) => {
      await engine.start();
      const file = await window.dj.readTrackById(id);
      if (!file) throw new Error('Track unavailable. Check the file or remove it from the queue.');
      const t = (await window.dj.libraryQuery({ search: `id:${id}`, limit: 1 }))[0];
      if(accept&&!accept())throw Error('Deck in use. Edit is in the library.')
      await loadTrackToDeck({ engine, bus, analysis }, d, {
        accept,
        file,
        meta: t ? { title: t.title, artist: t.artist, album: t.album, key: t.key, bpm: t.bpm, firstBeatFrame: t.firstBeatFrame } : undefined,
        coverPath: t?.location,
        libraryId: id,
      });
    },
    save: (q) => void window.dj?.settingsSet?.('autodjQueue', JSON.stringify(q)),
  });
  void window.dj?.settingsGet?.('autodjQueue').then((v) => {
    try {
      const q = JSON.parse(v ?? '[]');
      if (Array.isArray(q)) autodj.queue = q.filter((x) => typeof x === 'number');
    } catch {
      /* ignore */
    }
  });
  const broadcast = new BroadcastService(engine, bus);
  // MIDI clock out (Preferences > Controllers): 24 ppqn at the master tempo.
  let clockOut = '';
  const midiClock = new MidiClock({ bus, numDecks: NUM_DECKS, output: () => controllers.outputNamed(clockOut) });
  const setMidiClockOutput = (name: string) => {
    clockOut = name;
    if (name) void controllers.init().then(() => midiClock.enable(true)).catch(() => {});
    else midiClock.enable(false);
  };
  void window.dj?.settingsGet?.('midiClockOut').then((v) => v && setMidiClockOutput(v));
  // MIDI for light (Preferences > Controllers): beat / bar / phrase notes + level CC.
  let lightOut = '';
  const lighting = new LightingMidi(bus, NUM_DECKS, () => controllers.outputNamed(lightOut));
  const setLightingOutput = (name: string) => {
    lightOut = name;
    if (name) void controllers.init().then(() => lighting.enable(true)).catch(() => {});
    else lighting.enable(false);
  };
  void window.dj?.settingsGet?.('lightingOut').then((v) => v && setLightingOutput(v));
  const link = new LinkService(bus, engine, NUM_DECKS);
  const vinyl = new VinylService(engine, NUM_DECKS);
  const runtime = {
    broadcast,
    setMidiClockOutput,
    setLightingOutput,
    link,
    vinyl,
    autodj,
    keyboard,
    bus,
    engine,
    analysis,
    analysisQueue,
    stemQueue,
    stemThumbnails,
    controllers,
    recording,
    outputEmitter,
    bpmControl,
    recordingControl,
  };
  // Expose the runtime for e2e/debugging (drive sync, read positions, inspect the
  // bus from the page). Harmless in prod; invaluable for the Playwright loop. The
  // loadToDeck helper uses the REAL load pipeline (decode → peaks → engine), so
  // tests exercise exactly what the UI does.
  (globalThis as Record<string, unknown>).__dj = {
    ...runtime,
    performance: performanceTools,
    prepareTrack: (id: number, request: import('../shared/preparation.js').Request) => prepareTrack(engine, id, request),
    // libraryId (optional) ties the load to a library row: cues restore + persist, play
    // count + history are logged, exactly like a load from the library table.
    loadToDeck: (deckIndex: number, file: { name: string; data: ArrayBuffer; path?: string; isStem?: boolean }, libraryId?: number) =>
      loadTrackToDeck({ engine, bus, analysis }, deckIndex, { file, libraryId, coverPath: file.path }),
    /** Phrase-analyze a deck and write auto cues (MCP autocues). */
    autoCues: (deckIndex: number) => applyAutoCues(bus, deckIndex).map((c) => c.label),
    /** Name a hotcue (labels live off the bus) and persist it. */
    setCueLabel: (deckIndex: number, hotcueIndex: number, label: string | null) =>
      cuePersistence()?.setLabel(deckIndex, hotcueIndex, label),
  };
  return runtime;
}

export function DjProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [runtime] = useState(buildRuntime);
  const [started, setStarted] = useState(false);

  const start = useCallback(async () => {
    if (started) {
      return;
    }
    await applyLatencyPreference(runtime.engine);
    await runtime.engine.start();
    window.dj.librarySetSampleRate?.(runtime.engine.latencyMs()?.sampleRate ?? 48000);
    void restoreRouting(runtime.engine);
    void restoreInputs(runtime.engine);
    void runtime.vinyl.applyAll();
    setStarted(true);
    // Once the AudioContext exists we can decode, so kick off background analysis
    // of any songs the library hasn't processed yet (app-load / reload catch-up).
    // Re-check a few times in case the library DB query wasn't ready on the first
    // tick after a reload.
    const kick = () => {
      void runtime.analysisQueue.enqueueUnanalyzed();
      // backfill colored stem thumbnails so they're ready before you scroll to them
      void runtime.stemThumbnails.run();
    };
    kick();
    setTimeout(kick, 1500);
    setTimeout(kick, 5000);
    // Rescan-on-startup (Mixxx kRescanOnStartup): sync the library on launch so songs
    // added/removed since last time are picked up, then analyze the new ones. DEFAULT
    // ON — only an explicit '0' disables it (null/unset = on).
    void window.dj.settingsGet('rescanOnStartup').then((v) => {
      if (v !== '0') {
        void window.dj.librarySync().then(() => {
          kick();
        });
      }
    });
  }, [runtime, started]);

  // Auto-start the engine in Electron (our app, not an untrusted page → no autoplay-
  // gesture requirement; main.ts disables that policy). Only the WEB build needs a
  // user gesture, so there it starts on first interaction (track load / play) instead.
  useEffect(() => {
    const isWeb = (window as unknown as { __DJ_WEB__?: boolean }).__DJ_WEB__ === true;
    if (!isWeb && !started) void start();
  }, [started, start]);

  // SAB readback pump: the AudioWorklet writes play position, effective rate, and
  // VU levels into the shared buffer; this loop pulls them back into the bus each
  // frame so the UI (waveform position, BPM, meters) actually updates. Without it
  // get() only ever returns values the renderer itself set, so playback looks
  // frozen even when audio is running. The generation check makes it cheap.
  useEffect(() => {
    startPerfMonitor(3); // logs FPS + frame timing every 3s
    // SAB readback runs FIRST each frame on the shared loop, so the values the
    // waveform/meters read are this-frame fresh.
    return onFrame(() => runtime.bus.syncFromSab());
  }, [runtime]);

  // Start listening for MIDI controllers as soon as the app opens — no need to open
  // settings or start audio. Auto-loads the Generic MIDI mapping onto a connected
  // controller (and on hot-plug). Web MIDI is independent of the AudioContext.
  useEffect(() => {
    void runtime.controllers.autoConnect();
  }, [runtime]);

  useEffect(() => {
    return () => {
      runtime.recording.dispose();
      void runtime.engine.dispose();
      runtime.analysis.dispose();
      runtime.analysisQueue.dispose();
      runtime.stemQueue.dispose();
      runtime.stemThumbnails.dispose();
      runtime.controllers.dispose();
      runtime.outputEmitter.dispose();
      runtime.bpmControl.dispose();
      runtime.recordingControl.dispose();
    };
  }, [runtime]);

  return (
    <DjContext.Provider
      value={{
        bus: runtime.bus,
        engine: runtime.engine,
        analysis: runtime.analysis,
        analysisQueue: runtime.analysisQueue,
        stemQueue: runtime.stemQueue,
        stemThumbnails: runtime.stemThumbnails,
        controllers: runtime.controllers,
        recording: runtime.recording,
        outputEmitter: runtime.outputEmitter,
        bpmControl: runtime.bpmControl,
        recordingControl: runtime.recordingControl,
        keyboard: runtime.keyboard,
        autodj: runtime.autodj,
        broadcast: runtime.broadcast,
        setMidiClockOutput: runtime.setMidiClockOutput,
        setLightingOutput: runtime.setLightingOutput,
        link: runtime.link,
        vinyl: runtime.vinyl,
        started,
        start,
      }}
    >
      {children}
    </DjContext.Provider>
  );
}

export function useDj(): DjRuntime {
  const ctx = useContext(DjContext);
  if (!ctx) {
    throw new Error('useDj must be used within a DjProvider');
  }
  return ctx;
}

/**
 * Bind to a control value. Returns [value, setValue]. The analog of a Mixxx skin
 * <Connection> with both directions. Re-renders when the control changes.
 */
export function useControl(group: Group, key: Key): [number, (v: number) => void] {
  const { bus } = useDj();

  // Coalesce bus changes to at most ONE React re-render per animation frame. A MIDI
  // fader/knob sweep emits a BURST of bus updates (hundreds/sec); notifying React on
  // each one re-renders the component at MIDI rate → the laggy/janky fader animation.
  // The bus value updates instantly (audio stays correct); the UI only needs to repaint
  // at frame rate. getSnapshot still returns the live value, so the frame paints current.
  const subscribe = useCallback(
    (onChange: () => void) => {
      let dirty = false;
      let unsubFrame: (() => void) | null = null;
      const offBus = bus.connect(group, key, () => {
        if (dirty) return; // already scheduled for this frame
        dirty = true;
        unsubFrame = onFrame(() => {
          dirty = false;
          unsubFrame?.();
          unsubFrame = null;
          onChange();
        });
      });
      return () => {
        offBus();
        unsubFrame?.();
      };
    },
    [bus, group, key],
  );
  const getSnapshot = useCallback(() => bus.get(group, key), [bus, group, key]);

  const value = useSyncExternalStore(subscribe, getSnapshot);
  const setValue = useCallback((v: number) => bus.set(group, key, v), [bus, group, key]);

  return [value, setValue];
}

/** Read-only variant for display bindings. */
export function useControlValue(group: Group, key: Key): number {
  return useControl(group, key)[0];
}
