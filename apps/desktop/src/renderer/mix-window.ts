import {
  DeckKeys as D,
  MarkerKeys,
  MAX_HOTCUES,
  hotcueEnabledKey,
  hotcuePositionKey,
} from '@dj/control-bus';

const round = (n: number) => Math.round(n * 1000) / 1000;

/** Read one deck without seeking. Track seconds stay meaningful even while paused. */
export function mixWindow(
  get: (key: string) => number,
  labels: ReadonlyArray<string | null>,
  bars: number,
) {
  const duration = get(D.duration);
  const frames = get(D.trackSamples);
  if (!(duration > 0 && frames > 0)) throw Error('Track timing is unavailable');
  const position = Math.max(0, Math.min(1, get(D.playPosition))) * duration;
  const rate = get(D.rateRatio);
  const bpm = get(D.fileBpm);
  const blocked = get(D.scratching)
    ? 'scratch'
    : get(D.loopEnabled)
      ? 'loop'
      : get(D.vinylcontrolEnabled)
        ? 'vinyl'
        : !get(D.play)
          ? 'paused'
          : get(D.reverse) || get(D.reverseRoll) || !(rate > 0)
            ? 'non-forward'
            : null;
  const fixed = bpm > 0 && !get(D.variableTempo);
  const points: { label: string; slot: number | null; at: number }[] = [];
  const add = (frame: number, label: string, slot: number | null = null) => {
    const at = (frame / frames) * duration;
    if (frame >= 0 && at >= position && at <= duration) points.push({ label, slot, at });
  };
  for (let i = 1; i <= MAX_HOTCUES; i++) {
    if (get(hotcueEnabledKey(i))) add(get(hotcuePositionKey(i)), labels[i - 1] || 'Cue ' + i, i);
  }
  add(get(MarkerKeys.outroStartPosition), 'Outro start');
  add(get(MarkerKeys.outroEndPosition), 'Outro end');
  add(frames, 'Track end');
  return {
    positionSec: round(position),
    countdownUnavailable: blocked,
    fadeBars: bars,
    beatsPerBar: 4,
    fixedTempo: fixed,
    targets: points
      .sort((a, b) => a.at - b.at)
      .map(({ label, slot, at }) => {
        const delta = at - position;
        const start = fixed ? at - (bars * 240) / bpm : null;
        const fits = start !== null && start >= position;
        return {
          label,
          slot,
          trackSec: round(at),
          secondsUntil: blocked ? null : round(delta / rate),
          beatsUntil: fixed ? round((delta * bpm) / 60) : null,
          fadeFits: fixed ? fits : null,
          startFadeAtSec: fits ? round(start) : null,
          startFadeInSec: fits && !blocked ? round((start - position) / rate) : null,
        };
      }),
  };
}
