/**
 * Persist bus → output-device routing across launches. Device ids can rotate between
 * sessions (Chromium salts them), so we store the label too and match by id first, then
 * by label. Also the AudioContext latency preference ('audioLatency').
 */

import type { BusType, Engine, OutputDevice } from '@dj/audio-engine';

const KEY = 'audioRouting';
const BUSES: BusType[] = ['master', 'headphone', 'booth'];

type Saved = Partial<Record<BusType, { id: string; label: string }>>;

/** Pick the device a saved route refers to (pure, testable). */
export function matchDevice(saved: { id: string; label: string }, devices: readonly OutputDevice[]): string | null {
  if (saved.id === 'default') return 'default';
  if (devices.some((d) => d.deviceId === saved.id)) return saved.id;
  const byLabel = devices.find((d) => d.label === saved.label);
  return byLabel ? byLabel.deviceId : null;
}

export async function saveRouting(engine: Engine): Promise<void> {
  const devices = await engine.listOutputDevices();
  const out: Saved = {};
  for (const b of BUSES) {
    const id = engine.getOutputDevice(b);
    out[b] = { id, label: id === 'default' ? 'System default' : (devices.find((d) => d.deviceId === id)?.label ?? '') };
  }
  await window.dj.settingsSet(KEY, JSON.stringify(out));
}

export async function restoreRouting(engine: Engine): Promise<string[]> {
  const raw = await window.dj?.settingsGet?.(KEY);
  if (!raw) return [];
  let saved: Saved;
  try {
    saved = JSON.parse(raw) as Saved;
  } catch {
    return [];
  }
  const devices = await engine.listOutputDevices();
  const missing: string[] = [];
  for (const b of BUSES) {
    const s = saved[b];
    if (!s || s.id === 'default') continue;
    const id = matchDevice(s, devices);
    if (!id) {
      missing.push(`${b}: ${s.label || s.id}`);
      continue;
    }
    try {
      await engine.setOutputDevice(b, id);
    } catch (e) {
      missing.push(`${b}: ${String(e)}`);
    }
  }
  if (missing.length) console.warn('[audio] saved outputs not available, using default:', missing);
  return missing;
}

export async function applyLatencyPreference(engine: Engine): Promise<void> {
  const v = await window.dj?.settingsGet?.('audioLatency');
  if (v === 'balanced' || v === 'playback' || v === 'interactive') engine.latencyHint = v;
}
