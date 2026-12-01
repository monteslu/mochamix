/**
 * Number of decks (2 or 4), chosen in Preferences > Decks & Mixing and applied on restart:
 * the control bus, engine and layout are sized at boot.
 */
const KEY = 'dj-deck-count';

function read(): 2 | 4 {
  try {
    return localStorage.getItem(KEY) === '4' ? 4 : 2;
  } catch {
    return 2;
  }
}

export const NUM_DECKS: 2 | 4 = read();

export function setDeckCount(n: 2 | 4): void {
  try {
    localStorage.setItem(KEY, String(n));
  } catch {
    /* ignore */
  }
}
