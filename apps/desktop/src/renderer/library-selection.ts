/** The library row currently highlighted, for features outside the library panel (a
 *  sampler pad's "load the selected track"). Set by Library. */
import type { LibTrack } from '../shared/ipc.js';

let current: LibTrack | null = null;
let loader: ((samplerIndex: number) => void) | null = null;

export function setLibrarySelection(t: LibTrack | null, loadToSampler: (samplerIndex: number) => void): void {
  current = t;
  loader = loadToSampler;
}
export function librarySelection(): LibTrack | null {
  return current;
}
export function loadSelectionToSampler(samplerIndex: number): boolean {
  if (!current || !loader) return false;
  loader(samplerIndex);
  return true;
}
