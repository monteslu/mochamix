/**
 * Layout presets (titlebar): one click reshapes the screen for the job at hand, applied as
 * a class on .app (pure CSS, no re-mount, so nothing stops playing).
 *   perform  the default: decks + pads + library
 *   browse   prepping: compact decks (no platters/pads), the library takes the space
 *   booth    playing out: decks + mixer only, no library
 */
import { useSyncExternalStore } from 'react';

export type LayoutPreset = 'perform' | 'browse' | 'booth';
export const LAYOUTS: Array<{ id: LayoutPreset; label: string; hint: string }> = [
  { id: 'perform', label: 'Perform', hint: 'Decks, pads and library (default)' },
  { id: 'browse', label: 'Browse', hint: 'Prep: compact decks, big library' },
  { id: 'booth', label: 'Booth', hint: 'Playing out: decks and mixer only, no library' },
];

const KEY = 'dj-layout';
let current: LayoutPreset = read();
const listeners = new Set<() => void>();

function read(): LayoutPreset {
  try {
    const v = new URLSearchParams(location.search).get('layout') ?? localStorage.getItem(KEY);
    if (v === 'browse' || v === 'booth' || v === 'perform') return v;
  } catch {
    /* ignore */
  }
  return 'perform';
}

export function setLayout(l: LayoutPreset): void {
  current = l;
  try {
    localStorage.setItem(KEY, l);
  } catch {
    /* ignore */
  }
  for (const f of listeners) f();
}

export function useLayout(): LayoutPreset {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}
