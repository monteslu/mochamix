/**
 * Renderer half of live broadcasting: taps the master bus into a MediaRecorder
 * (WebM/Opus, ~250 ms chunks) and ships the chunks to the main process, which holds the
 * Icecast connection. Driven by [Shoutcast],enabled (Mixxx), so a controller button or the
 * Broadcast preferences can go live; status mirrors to [Shoutcast],status.
 */

import { BROADCAST, BroadcastKeys, type ControlBus } from '@dj/control-bus';
import type { Engine } from '@dj/audio-engine';
import type { BroadcastSettings } from '../shared/ipc.js';

const STATUS_CODE: Record<string, number> = { off: 0, connecting: 1, retrying: 1, live: 2, failed: 3 };

export class BroadcastService {
  private rec: MediaRecorder | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private offs: Array<() => void> = [];
  detail = '';

  constructor(
    private readonly engine: Engine,
    private readonly bus: ControlBus,
  ) {
    this.offs.push(
      bus.connect(BROADCAST, BroadcastKeys.enabled, (v) => void (v > 0.5 ? this.start() : this.stop())),
      window.dj?.onBroadcastStatus?.((s) => {
        this.detail = s.detail ?? '';
        bus.set(BROADCAST, BroadcastKeys.status, STATUS_CODE[s.status] ?? 0);
        if (s.status === 'failed') {
          this.stopRecorder();
          bus.set(BROADCAST, BroadcastKeys.enabled, 0);
        }
      }) ?? (() => {}),
    );
  }

  private async settings(): Promise<BroadcastSettings | null> {
    try {
      const raw = await window.dj.settingsGet('broadcast');
      return raw ? (JSON.parse(raw) as BroadcastSettings) : null;
    } catch {
      return null;
    }
  }

  async start(): Promise<void> {
    const cfg = await this.settings();
    if (!cfg?.host || !cfg.password) {
      this.detail = 'set the server in Preferences > Broadcast first';
      this.bus.set(BROADCAST, BroadcastKeys.status, 3);
      this.bus.set(BROADCAST, BroadcastKeys.enabled, 0);
      return;
    }
    await this.engine.start();
    const ctx = this.engine.audioContext!;
    const buses = this.engine.getBuses()!;
    this.dest = ctx.createMediaStreamDestination();
    buses.master.connect(this.dest);
    const kbps = cfg.bitrateKbps ?? 160;
    this.rec = new MediaRecorder(this.dest.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: kbps * 1000 });
    this.rec.ondataavailable = (e) => {
      if (e.data.size) void e.data.arrayBuffer().then((b) => window.dj.broadcastChunk(b));
    };
    await window.dj.broadcastStart(cfg);
    this.rec.start(250);
  }

  private stopRecorder(): void {
    if (this.rec && this.rec.state !== 'inactive') this.rec.stop();
    this.rec = null;
    try {
      if (this.dest) this.engine.getBuses()?.master.disconnect(this.dest);
    } catch {
      /* already gone */
    }
    this.dest = null;
  }

  async stop(): Promise<void> {
    this.stopRecorder();
    await window.dj?.broadcastStop?.();
  }

  dispose(): void {
    this.stopRecorder();
    for (const off of this.offs) off();
  }
}
