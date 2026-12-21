import { expect, it } from 'vitest';
import { mixWindow } from './mix-window.js';

function read(extra: Record<string, number | undefined> = {}) {
  const values: Record<string, number | undefined> = {
    duration: 100,
    track_samples: 4800000,
    playposition: 0.25,
    rate_ratio: 1.25,
    play: 1,
    file_bpm: 120,
    hotcue_1_enabled: 1,
    hotcue_1_position: 48000 * 50,
    hotcue_2_enabled: 1,
    hotcue_2_position: 48000 * 10,
    hotcue_3_enabled: 1,
    hotcue_3_position: 48000 * 30,
    outro_start_position: 48000 * 90,
    outro_end_position: -1,
    ...extra,
  };
  return mixWindow((k) => values[k] ?? 0, ['Drop', 'Intro', 'Lift'], 4);
}

it('sorts future targets, separates file time from live time and checks fade length', () => {
  const { targets } = read();
  expect(targets.map((t) => t.label)).toEqual(['Lift', 'Drop', 'Outro start', 'Track end']);
  expect(targets[0]).toMatchObject({ fadeFits: false, startFadeInSec: null });
  expect(targets[1]).toMatchObject({
    slot: 1,
    trackSec: 50,
    secondsUntil: 20,
    beatsUntil: 50,
    fadeFits: true,
    startFadeAtSec: 42,
    startFadeInSec: 13.6,
  });
});

it('does not extrapolate live times while the transport is held or reversing', () => {
  for (const change of [
    { play: 0 },
    { loop_enabled: 1 },
    { scratch2_enable: 1 },
    { rate_ratio: -1 },
    { vinylcontrol_enabled: 1 },
  ]) {
    expect(read(change).targets[1]).toMatchObject({ secondsUntil: null, startFadeInSec: null });
  }
});

it('withholds beat and fade estimates for missing or drifting grids', () => {
  for (const change of [{ file_bpm: 0 }, { variable_tempo: 1 }]) {
    expect(read(change).targets[1]).toMatchObject({
      secondsUntil: 20,
      beatsUntil: null,
      fadeFits: null,
      startFadeAtSec: null,
    });
  }
});
