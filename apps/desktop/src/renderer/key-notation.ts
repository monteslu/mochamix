/**
 * App-wide key notation preference (Camelot 8A / Open Key 1m / musical Am). Keys are
 * STORED as Camelot in the library; this only changes how they are shown.
 */
import { useSyncExternalStore } from 'react';
import { camelotToKey, formatKey, type KeyNotation } from '@dj/analysis';

const KEY = 'dj-key-notation';
let current: KeyNotation = load();
const listeners = new Set<() => void>();

function load(): KeyNotation {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'openkey' || v === 'musical' || v === 'camelot') return v;
  } catch {
    /* ignore */
  }
  return 'camelot';
}

export function setKeyNotation(n: KeyNotation): void {
  current = n;
  try {
    localStorage.setItem(KEY, n);
  } catch {
    /* ignore */
  }
  for (const l of listeners) l();
}

export function getKeyNotation(): KeyNotation {
  return current;
}

export function useKeyNotation(): KeyNotation {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getKeyNotation,
  );
}

/** Show a stored (Camelot) key string in the chosen notation; unknown strings pass through. */
export function displayKey(camelot: string | null | undefined, notation: KeyNotation = current): string {
  if (!camelot) return '';
  const k = camelotToKey(camelot);
  return k ? formatKey(k, notation) : camelot;
}
