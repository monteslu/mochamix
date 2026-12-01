/**
 * ControllerService — the renderer-side Web MIDI host. Requests MIDI access,
 * lets a mapping (parsed from .midi.xml) drive the control bus via the EngineApi,
 * and runs the mapping's JS in a sandboxed scope with the Mixxx `engine`/`midi`/
 * `console` globals (so stock Mixxx mapping scripts run nearly unchanged).
 *
 * This is the renderer half of M7. The mapping XML + JS are loaded as strings
 * (bundled or fetched); we execute the JS in a Function scope that closes over
 * the engine/midi globals — the same contract Mixxx's QJSEngine provides.
 */

import {
  EngineApi,
  MidiRouter,
  parseMidiMapping,
  runMappingScript,
  isLearnable,
  HidController,
  type MidiMapping,
  type LearnedMessage,
} from '@dj/controller-host';
import type { ControlBus } from '@dj/control-bus';
import { GENERIC_MIDI_XML, GENERIC_MIDI_JS } from './mappings/generic-midi.js';

export interface LoadedMapping {
  name: string;
  router: MidiRouter;
  mapping: MidiMapping;
}

// Words that appear in OS-assigned MIDI port names but carry no device identity, so
// they must not count toward a match (else "Numark DJ2GO2 Touch" vs "DJ2GO2 Touch
// MIDI 1" would only share the meaningless "touch"/"midi"). Pure numbers (port
// indices like the "1" in "… MIDI 1") are dropped too.
const NOISE_TOKENS = new Set(['midi', 'port', 'in', 'out', 'input', 'output', 'device', 'usb']);

/** Significant identity tokens of a device/mapping name (lowercased, alnum, de-noised). */
export function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !NOISE_TOKENS.has(t) && !/^\d+$/.test(t));
}

/**
 * A virtual/loopback port (ALSA "Midi Through", IAC, "Network", etc.) — never a real
 * controller, so auto-connect must skip it. (Users can still pick one manually.)
 */
export function isVirtualPort(name: string | null | undefined): boolean {
  if (!name) return false;
  return /\b(midi through|through port|iac|loopmidi|network|virtual)\b/i.test(name);
}

/**
 * Match a MIDI port to a requested name. Exact (case-insensitive) wins; otherwise the
 * port matches if it shares a significant identity token with the requested name — so a
 * mapping named "Numark DJ2GO2 Touch" binds to the OS device "DJ2GO2 Touch MIDI 1"
 * (shared token "dj2go2"), which plain substring matching missed. Prefers the candidate
 * with the most shared tokens.
 */
export function matchPort<T extends { name: string | null }>(ports: T[], name: string): T | null {
  const want = name.toLowerCase();
  const exact = ports.find((p) => p.name && p.name.toLowerCase() === want);
  if (exact) return exact;
  const wantTokens = new Set(nameTokens(name));
  if (wantTokens.size === 0) return null;
  let best: T | null = null;
  let bestScore = 0;
  for (const p of ports) {
    if (!p.name) continue;
    const score = nameTokens(p.name).filter((t) => wantTokens.has(t)).length;
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

export class ControllerService {
  private readonly engine: EngineApi;
  private access: MIDIAccess | null = null;
  /** True once the user manually picked a mapping (auto-connect then stays out of the way). */
  private userLoaded = false;
  /** True while restoreSavedMapping() is in flight — blocks the auto-connect race. */
  private restoring = false;
  /** Set synchronously on the first autoConnect() so StrictMode's 2nd call is a no-op. */
  private autoConnectStarted = false;
  /** Guards the one-time statechange hook for auto-connect. */
  private autoHooked = false;
  /** Cached Mixxx `script` helper global (common-controller-scripts.js), built once. */
  private scriptGlobalCache: unknown = null;
  private current: {
    router: MidiRouter;
    input: MIDIInput | null;
    output: MIDIOutput | null;
    onmidi: (e: MIDIMessageEvent) => void;
  } | null = null;

  constructor(private readonly bus: ControlBus) {
    this.engine = new EngineApi({ bus, log: (m) => console.log('[mapping]', m) });
  }

  /** Request Web MIDI access. Returns the available input device names. */
  async init(): Promise<{ inputs: string[]; outputs: string[] }> {
    if (!navigator.requestMIDIAccess) {
      console.warn('[midi] Web MIDI not available (navigator.requestMIDIAccess missing)');
      throw new Error('Web MIDI not available');
    }
    if (!this.access) {
      console.log('[midi] requesting Web MIDI access…');
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      console.log('[midi] access granted');
      // Hot-plug: log + re-report when a device connects/disconnects.
      this.access.onstatechange = (e) => {
        const port = e.port;
        if (port) {
          console.log(
            `[midi] statechange: ${port.type} "${port.name}" → ${port.state}/${port.connection}`,
          );
        }
        this.logDevices();
      };
    }
    const inputs = [...this.access.inputs.values()].map((i) => i.name ?? 'unknown');
    const outputs = [...this.access.outputs.values()].map((o) => o.name ?? 'unknown');
    console.log(
      `[midi] ${inputs.length} input(s): ${inputs.join(', ') || '(none)'} | ${outputs.length} output(s): ${outputs.join(', ') || '(none)'}`,
    );
    return { inputs, outputs };
  }

  private logDevices(): void {
    if (!this.access) return;
    const ins = [...this.access.inputs.values()].map((i) => `"${i.name}" [${i.state}]`);
    const outs = [...this.access.outputs.values()].map((o) => `"${o.name}" [${o.state}]`);
    console.log(`[midi] devices now — inputs: ${ins.join(', ') || '(none)'} · outputs: ${outs.join(', ') || '(none)'}`);
  }

  /**
   * Auto-start MIDI on app open: request access, and if a controller is present, load
   * the built-in Generic MIDI mapping onto the first input so it's listening
   * immediately — no need to open settings. Also re-runs on hot-plug (statechange) so
   * plugging a controller in AFTER launch just works. A manual loadMapping() takes
   * precedence (we don't auto-override the user's chosen mapping).
   */
  async autoConnect(): Promise<void> {
    // Idempotent: React StrictMode (and any re-render) invokes the mounting effect
    // TWICE in dev, so this was running twice → two restores raced, two mappings loaded,
    // two routers + two midimessage listeners fought over every control (a press toggles
    // twice → nets to nothing → "hardly any of it works"). Guard set SYNCHRONOUSLY so the
    // second call bails before the first's first await.
    if (this.autoConnectStarted) return;
    this.autoConnectStarted = true;
    try {
      await this.init();
    } catch {
      this.autoConnectStarted = false; // allow a retry if Web MIDI wasn't ready
      return;
    }
    // Register the hot-plug handler BEFORE restoring, but gate it on `restoring` so a
    // device connecting mid-restore can't race in and auto-load Generic on top of (or
    // instead of) the user's saved mapping. (This race caused the "loads twice" / wrong-
    // mapping-wins behavior.)
    if (this.access && !this.autoHooked) {
      this.autoHooked = true;
      const access = this.access;
      const prev = access.onstatechange;
      access.onstatechange = (e) => {
        if (typeof prev === 'function') prev.call(access, e);
        if (!this.userLoaded && !this.restoring) this.attachGenericToFirstInput();
      };
    }
    // Restore the user's saved mapping first, so their controller setup survives a
    // restart instead of falling back to Generic. Only if there's no saved choice do
    // we auto-connect Generic to a connected controller.
    await this.restoreSavedMapping();
    if (!this.userLoaded && !this.restoring) this.attachGenericToFirstInput();
  }

  /**
   * On launch, reload the controller mapping the user last chose (persisted in
   * userData). Marks userLoaded so auto-connect won't override it. No-op if nothing
   * was saved, the dj bridge is absent (browser mode), or the load fails.
   */
  private async restoreSavedMapping(): Promise<void> {
    if (this.userLoaded) return;
    // Block auto-connect for the WHOLE async restore (read config + load mapping), so a
    // device hot-connecting in the gap can't load Generic on top of the saved mapping.
    this.restoring = true;
    try {
      let saved: { mapping: string; device: string | null } | null;
      try {
        saved = (await window.dj?.controllerConfigGet?.()) ?? null;
      } catch {
        return;
      }
      if (!saved?.mapping) return;
      try {
        if (saved.mapping === 'generic') {
          this.loadMapping(
            GENERIC_MIDI_XML,
            GENERIC_MIDI_JS,
            saved.device ?? undefined,
            saved.device ?? undefined,
            true, // restore counts as the user's choice → don't auto-override
          );
          console.log(
            `[midi] restored saved mapping "Generic MIDI"${saved.device ? ` on ${saved.device}` : ''}`,
          );
        } else {
          const res = await this.loadMixxxMapping(saved.mapping, true, saved.device ?? undefined);
          if (res) {
            console.log(
              `[midi] restored saved mapping "${res.name}"${saved.device ? ` on ${saved.device}` : ''}`,
            );
          } else {
            console.warn(`[midi] saved mapping "${saved.mapping}" could not be restored`);
            this.userLoaded = false; // let auto-connect try instead
          }
        }
      } catch (e) {
        console.warn('[midi] failed to restore saved mapping', e);
        this.userLoaded = false;
      }
    } finally {
      this.restoring = false;
    }
  }

  private attachGenericToFirstInput(): void {
    if (!this.access) return;
    // Auto-connect only to a REAL controller. ALSA always exposes "Midi Through Port-0"
    // (a virtual loopback) — auto-binding Generic to it does nothing useful and just
    // masks "no controller". Skip virtual/through ports entirely; if the only connected
    // inputs are virtual, wait (a real controller will trigger statechange). The user
    // can still pick a virtual port manually in settings.
    const connected = [...this.access.inputs.values()].filter((i) => i.state === 'connected');
    const first = connected.find((i) => !isVirtualPort(i.name));
    if (!first) {
      console.log('[midi] no controller connected yet — will auto-connect when one is plugged in');
      return;
    }
    // Already attached to this device? don't reload.
    if (this.current && this.current.input && this.current.input.name === first.name) return;
    console.log(`[midi] auto-connecting Generic MIDI mapping to "${first.name}"`);
    this.loadMapping(
      GENERIC_MIDI_XML,
      GENERIC_MIDI_JS,
      first.name ?? undefined,
      first.name ?? undefined,
      false, // auto, not a manual user choice
    );
  }

  /**
   * Load a mapping: parse the XML, run the JS to collect its function prefixes,
   * bind a MidiRouter, and attach to the named input/output device.
   */
  loadMapping(
    xml: string,
    js: string,
    inputName?: string,
    outputName?: string,
    manual = true,
    scriptGlobal?: unknown,
    realm?: { global: object },
  ): LoadedMapping {
    if (manual) this.userLoaded = true;
    const mapping = parseMidiMapping(xml);
    // Make the mapping's <settings> defaults available to engine.getSetting before the
    // script runs (scripts branch on these at init).
    this.engine.setMappingSettings(mapping.settings);

    // Find the device's output for LED feedback.
    const output = outputName ? this.findOutput(outputName) : this.findOutput(mapping.name);
    const send = (status: number, d1: number, d2: number) => {
      output?.send([status, d1, d2]);
    };

    // The `midi` global the scripts use for output (incl. sysex for device init/LEDs).
    const sysexOut = outputName ? this.findOutput(outputName) : output;
    const midi = {
      sendShortMsg: (status: number, d1: number, d2: number) => send(status, d1, d2),
      sendSysexMsg: (data: number[]) => {
        try {
          sysexOut?.send(data);
        } catch {
          /* device may reject malformed sysex; ignore */
        }
      },
    };

    // Run the mapping JS (already concatenated: lodash → midi-components → device
    // script) in a scope with the Mixxx globals. `scriptGlobal` is the common-
    // controller-scripts.js `script` helper object (or {} for the simple generic map).
    const { functions, resolveHandler, prefixObjects } = runMappingScript(
      js,
      mapping,
      this.engine,
      midi,
      console,
      scriptGlobal,
      undefined,
      realm,
    );

    const router = new MidiRouter({
      bus: this.bus,
      engine: this.engine,
      mapping,
      scripts: functions,
      // Resolve handlers lazily so component controls created in init() (play/cue/
      // faders/hotcues) actually dispatch — they don't exist when the script first runs.
      resolveScript: resolveHandler,
      send,
    });

    // Attach to the input device.
    const input = inputName ? this.findInput(inputName) : this.findInput(mapping.name);
    let msgCount = 0;
    const onmidi = (e: MIDIMessageEvent) => {
      const d = e.data;
      if (d && d.length >= 3) {
        // Log the first few messages so the user can confirm events ARE arriving,
        // then go quiet (one line per 500 after) to avoid flooding the console.
        if (msgCount < 8 || msgCount % 500 === 0) {
          console.log(
            `[midi] in #${msgCount}: status=0x${d[0]!.toString(16)} d1=${d[1]} d2=${d[2]}`,
          );
        }
        msgCount++;
        router.handleMessage(d[0]!, d[1]!, d[2]!);
      }
    };
    if (input) {
      input.addEventListener('midimessage', onmidi as EventListener);
      console.log(`[midi] mapping "${mapping.name}" attached to input "${input.name}" — listening`);
    } else {
      console.warn(
        `[midi] mapping "${mapping.name}" loaded but NO matching input device found` +
          (inputName ? ` for "${inputName}"` : ` for mapping name "${mapping.name}"`),
      );
    }

    // Call each prefix's init().
    for (const sf of mapping.scriptFiles) {
      prefixObjects[sf.functionPrefix]?.init?.(mapping.name, false);
    }

    this.disposeCurrent();
    this.current = { router, input, output, onmidi };
    return { name: mapping.name, router, mapping };
  }

  /**
   * Load one of the BUNDLED Mixxx mappings by its .midi.xml filename. Reads the XML,
   * resolves its <file> list (lodash.mixxx.js → midi-components-0.0.js → device script,
   * in order), concatenates them, builds the `script` helper global from
   * common-controller-scripts.js, and runs them all in one scope — exactly the global
   * environment a Mixxx mapping expects. Their mappings ARE JavaScript, so they run
   * nearly verbatim once the globals are right. `manual` marks a user choice.
   */
  async loadMixxxMapping(
    xmlFilename: string,
    manual = true,
    deviceName?: string,
  ): Promise<LoadedMapping | null> {
    const xml = await window.dj.controllersReadFile(xmlFilename);
    if (!xml) {
      console.warn(`[midi] mapping file not found: ${xmlFilename}`);
      return null;
    }
    // Parse just to discover the <file> list (full parse happens in loadMapping too).
    const mapping = parseMidiMapping(xml);
    const fileNames = mapping.scriptFiles.map((f) => f.filename).filter(Boolean);

    // Read + concatenate every referenced script file IN ORDER (helpers first). Missing
    // files are skipped with a warning (some mappings reference files we don't ship).
    const parts: string[] = [];
    for (const fn of fileNames) {
      const content = await window.dj.controllersReadFile(fn);
      if (content) parts.push(`// ==== ${fn} ====\n${content}`);
      else console.warn(`[midi] referenced script not found: ${fn}`);
    }
    const js = parts.join('\n;\n');

    // Each mapping gets its OWN JS realm (a hidden iframe), like Mixxx gives each
    // controller its own engine: some mappings extend built-in prototypes (Launchpad
    // Mini does `Key = Object; Key.prototype.color = ...`), which in the app's realm
    // would leak into everything else.
    const realm = this.newRealm();
    const scriptGlobal = await this.buildScriptGlobal(realm);
    if (xmlFilename.endsWith('.hid.xml')) {
      await this.loadHidMapping(xml, js, scriptGlobal, realm);
      return null;
    }
    console.log(
      `[midi] loading Mixxx mapping "${mapping.name}" (${fileNames.length} script file(s))`,
    );
    // Bind to the user's explicitly-picked device when given; else fall back to
    // matching the mapping name against connected devices (token match).
    return this.loadMapping(xml, js, deviceName, deviceName, manual, scriptGlobal, realm);
  }

  /**
   * Build the Mixxx `script` global by running common-controller-scripts.js (it defines
   * `var script = {}; script.foo = …`). Cached — it's the same for every mapping.
   */
  private realmFrame: HTMLIFrameElement | null = null;

  /** A fresh JS realm for the next mapping (the previous one is discarded). */
  private newRealm(): { global: object } {
    this.realmFrame?.remove();
    const f = document.createElement('iframe');
    f.style.display = 'none';
    f.setAttribute('aria-hidden', 'true');
    document.body.appendChild(f);
    this.realmFrame = f;
    return { global: f.contentWindow as unknown as object };
  }

  private async buildScriptGlobal(realm?: { global: object }): Promise<unknown> {
    if (!realm && this.scriptGlobalCache) return this.scriptGlobalCache;
    const src = await window.dj.controllersReadFile('common-controller-scripts.js');
    if (!src) {
      console.warn('[midi] common-controller-scripts.js not found — `script` helpers unavailable');
      this.scriptGlobalCache = {};
      return this.scriptGlobalCache;
    }
    try {
      // Run it in a scope with engine/console; recover the `script` object via `this`.
      const F = (realm?.global as { Function?: FunctionConstructor } | undefined)?.Function ?? Function;
      const factory = new F(
        'engine',
        'console',
        `${src}\n; try { this.script = script; } catch(e){} ; return this;`,
      );
      const out = factory.call({}, this.engine, console) as { script?: unknown };
      if (realm) return out.script ?? {};
      this.scriptGlobalCache = out.script ?? {};
    } catch (e) {
      console.warn('[midi] failed to build `script` global', e);
      this.scriptGlobalCache = {};
    }
    return this.scriptGlobalCache;
  }


  /**
   * MIDI learn: resolve with the first learnable message (note-on / CC) from ANY input,
   * collecting ~600 ms of follow-up messages on that control so a knob can be told from
   * a CC button. Rejects after `timeoutMs`.
   */
  async learnNext(timeoutMs = 10000): Promise<{ device: string; messages: LearnedMessage[] }> {
    await this.init();
    const inputs = [...(this.access?.inputs.values() ?? [])];
    if (!inputs.length) throw new Error('No MIDI controller connected');
    return new Promise((resolve, reject) => {
      let first: { device: string; status: number; midino: number } | null = null;
      const msgs: LearnedMessage[] = [];
      const listeners: Array<[MIDIInput, (e: Event) => void]> = [];
      const done = (err?: Error) => {
        clearTimeout(timer);
        for (const [inp, l] of listeners) inp.removeEventListener('midimessage', l);
        if (err) reject(err);
        else resolve({ device: first!.device, messages: msgs });
      };
      const timer = setTimeout(() => done(first ? undefined : new Error('No MIDI message received')), timeoutMs);
      for (const input of inputs) {
        const l = (e: Event) => {
          const d = (e as MIDIMessageEvent).data;
          if (!d || d.length < 3) return;
          const [status, midino, value] = [d[0]!, d[1]!, d[2]!];
          if (!first) {
            if (!isLearnable(status, value)) return;
            first = { device: input.name ?? 'MIDI', status, midino };
            msgs.push({ status, midino, value });
            clearTimeout(timer);
            setTimeout(() => done(), 600);
          } else if (status === first.status && midino === first.midino) {
            msgs.push({ status, midino, value });
          }
        };
        input.addEventListener('midimessage', l);
        listeners.push([input, l]);
      }
    });
  }

  /** A MIDI output by (partial) name, for MIDI clock out. */
  outputNamed(name: string): MIDIOutput | null {
    if (!name) return null;
    return this.findOutput(name);
  }

  private hid: { device: HIDDevice; onInput: (e: HIDInputReportEvent) => void; shutdown: () => void } | null = null;

  /**
   * Load a Mixxx HID mapping over WebHID: pick the device the mapping declares
   * (<devices><product vendor_id product_id usage_page usage>), read its feature reports
   * before init() (calibration), size not-yet-received input reports from the descriptor,
   * and feed every input report to the mapping's incomingData (report id prepended, Mixxx).
   */
  async loadHidMapping(xml: string, js: string, scriptGlobal: unknown, realm: { global: object }): Promise<void> {
    if (!('hid' in navigator)) throw new Error('WebHID is not available');
    const mapping = parseMidiMapping(xml);
    this.engine.setMappingSettings(mapping.settings);
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const filters = [...doc.querySelectorAll('devices product')].map((p) => {
      const n = (a: string) => (p.getAttribute(a) ? Number(p.getAttribute(a)) : undefined);
      return { vendorId: n('vendor_id'), productId: n('product_id'), usagePage: n('usage_page'), usage: n('usage') };
    }).map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined && !Number.isNaN(v))) as HIDDeviceFilter);
    const hid = (navigator as Navigator & { hid: HID }).hid;
    let [device] = (await hid.getDevices()).filter((d) => filters.some((f) => (!f.vendorId || f.vendorId === d.vendorId) && (!f.productId || f.productId === d.productId)));
    if (!device) [device] = await hid.requestDevice({ filters });
    if (!device) throw new Error(`no ${mapping.name} connected`);
    if (!device.opened) await device.open();
    this.disposeCurrent();
    const sizes = new Map<string, number>();
    const featureIds: number[] = [];
    for (const c of device.collections) {
      for (const [kind, reports] of [['input', c.inputReports ?? []], ['feature', c.featureReports ?? []]] as const) {
        for (const r of reports) {
          const bits = (r.items ?? []).reduce((a, it) => a + (it.reportSize ?? 0) * (it.reportCount ?? 0), 0);
          sizes.set(`${kind}:${r.reportId}`, Math.ceil(bits / 8));
          if (kind === 'feature' && r.reportId != null) featureIds.push(r.reportId);
        }
      }
    }
    const ctrl = new HidController(
      {
        sendReport: (id, d) => device!.sendReport(id, d as Uint8Array<ArrayBuffer>),
        sendFeatureReport: (id, d) => device!.sendFeatureReport(id, d as Uint8Array<ArrayBuffer>),
        receiveFeatureReport: async (id) => {
          const v = await device!.receiveFeatureReport(id);
          return new Uint8Array(v.buffer, v.byteOffset + 1, v.byteLength - 1); // drop the id byte
        },
      },
      (kind, id) => sizes.get(`${kind}:${id}`) ?? 0,
    );
    await ctrl.prefetchFeatures(featureIds);
    const midi = { sendShortMsg: () => {}, sendSysexMsg: () => {} };
    const { prefixObjects } = runMappingScript(js, mapping, this.engine, midi, console, scriptGlobal, ctrl.api(), realm);
    const prefixes = mapping.scriptFiles.map((f) => f.functionPrefix).filter(Boolean);
    const onInput = (e: HIDInputReportEvent) => {
      const data = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
      ctrl.recordInput(e.reportId, data);
      const framed = HidController.framed(e.reportId, data);
      for (const p of prefixes) (prefixObjects[p] as { incomingData?: (d: Uint8Array, l: number) => void } | undefined)?.incomingData?.(framed, framed.length);
    };
    device.addEventListener('inputreport', onInput);
    for (const p of prefixes) prefixObjects[p]?.init?.(mapping.name, false);
    this.hid = {
      device,
      onInput,
      shutdown: () => {
        for (const p of prefixes) prefixObjects[p]?.shutdown?.();
      },
    };
    this.userLoaded = true;
    console.log(`[hid] mapping "${mapping.name}" attached to ${device.productName}`);
  }

  private findInput(name: string): MIDIInput | null {
    return matchPort([...(this.access?.inputs.values() ?? [])], name);
  }

  private findOutput(name: string): MIDIOutput | null {
    return matchPort([...(this.access?.outputs.values() ?? [])], name);
  }

  private disposeCurrent(): void {
    if (this.hid) {
      try {
        this.hid.shutdown();
      } catch {
        /* mapping shutdown failed */
      }
      this.hid.device.removeEventListener('inputreport', this.hid.onInput);
      this.hid = null;
      this.engine.stopAllTimers();
    }
    if (this.current) {
      this.current.input?.removeEventListener(
        'midimessage',
        this.current.onmidi as EventListener,
      );
      this.current.router.dispose();
      // Stop the old mapping's LED-refresh / one-shot timers. router.dispose() only
      // releases control→LED connections; engine timers started in init() would
      // otherwise keep firing against the stale (possibly disconnected) device after a
      // mapping switch. The next mapping re-creates its own timers in its init().
      this.engine.stopAllTimers();
      this.current = null;
    }
  }

  dispose(): void {
    this.disposeCurrent();
  }
}
