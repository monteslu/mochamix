import {
  decodeBeatgrid,
  beatgridToTempoMarkers,
  decodeMarkers2,
  markers2ToInterop,
  type InteropTrack,
} from '@dj/interop';

export function seratoTags(
  location: string,
  tags: readonly { id: string; value: unknown }[],
): InteropTrack {
  const t: InteropTrack = { location, cues: [] };
  for (const { id, value } of tags) {
    const obj = value as { description?: string; data?: unknown } | null;
    const key = String(obj?.description ?? id)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    const payload = obj?.data ?? value;
    if (typeof payload !== 'string' && !(payload instanceof Uint8Array)) continue;
    try {
      if (key.endsWith('seratomarkers2')) {
        const { cues, trackColor } = markers2ToInterop(decodeMarkers2(payload));
        t.cues = cues;
        if (trackColor != null) t.color = trackColor;
      }
      if (key.endsWith('seratobeatgrid')) {
        const grid = decodeBeatgrid(payload);
        const first = grid && beatgridToTempoMarkers(grid)[0];
        if (
          first &&
          first.bpm > 0 &&
          Number.isFinite(first.bpm) &&
          Number.isFinite(first.startSec)
        ) {
          t.bpm = first.bpm;
          t.firstBeatSec = first.startSec;
        }
      }
    } catch {
      /* A damaged optional frame must not prevent playback. */
    }
  }
  return t;
}
