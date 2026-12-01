/**
 * Serato stores colors in file tags differently from how it displays them.
 * Track colors use an offset scheme; hot cue colors map index-wise between
 * the legacy "track metadata" palette (stored) and the Serato DJ Pro palette
 * (displayed). Ported from Mixxx track/serato/color.cpp.
 */

/** Stored value meaning "no color". */
export const SERATO_NO_COLOR = 0xffffff;

export function seratoTrackColorToDisplayed(stored: number): number | undefined {
  if (stored === SERATO_NO_COLOR) return undefined;
  if (stored === 0x999999) return 0x090909;
  if (stored === 0x000000) return 0x333333;
  return stored < 0x666666 ? stored + 0x99999a : stored - 0x666666;
}

export function seratoTrackColorFromDisplayed(displayed: number | undefined): number {
  if (displayed === undefined) return SERATO_NO_COLOR;
  if (displayed === 0x090909) return 0x999999;
  if (displayed === 0x333333) return 0x000000;
  if (displayed === 0x999999) return 0x999998;
  if (displayed === 0x99999a) return 0x99999b;
  return displayed < 0x99999a ? displayed + 0x666666 : displayed - 0x99999a;
}

const STORED_HOTCUE_PALETTE = [
  0xcc0000, 0xcc4400, 0xcc8800, 0xcccc00, 0x88cc00, 0x44cc00, 0x00cc00, 0x00cc44, 0x00cc88,
  0x00cccc, 0x0088cc, 0x0044cc, 0x0000cc, 0x4400cc, 0x8800cc, 0xcc00cc, 0xcc0088, 0xcc0044,
];

const DISPLAYED_HOTCUE_PALETTE = [
  0xc02626, 0xdb4e27, 0xf8821a, 0xfac313, 0x4eb648, 0x006838, 0x1fad26, 0x8dc63f, 0x2b3673,
  0x1dbebd, 0x0f88ca, 0x16308b, 0x173ba2, 0x5c3f97, 0x6823b6, 0xce359e, 0xdc1d49, 0xc71136,
];

export function seratoHotcueColorToDisplayed(stored: number): number | undefined {
  if (stored === SERATO_NO_COLOR) return undefined;
  const i = STORED_HOTCUE_PALETTE.indexOf(stored);
  return i >= 0 ? DISPLAYED_HOTCUE_PALETTE[i]! : stored;
}

export function seratoHotcueColorFromDisplayed(displayed: number | undefined): number {
  if (displayed === undefined) return SERATO_NO_COLOR;
  const i = DISPLAYED_HOTCUE_PALETTE.indexOf(displayed);
  return i >= 0 ? STORED_HOTCUE_PALETTE[i]! : displayed;
}
