import { it, expect } from 'vitest';
import { parseGrid } from './stem-grid.js';
const grid = {
  version: 1,
  grid: { bpm: 120, firstDownbeat: 0.25, beatsPerBar: 4, constant: true },
};
it('maps Cheerion section bars from the decoded downbeat without applying priming twice', () => {
  const sections = [
    { bar: 9, name: 'Hook' },
    { bar: 1, name: 'Intro' },
    { bar: 17, name: 'Outro' },
  ];
  expect(parseGrid({ ...grid, phrases: { sections } }, 25).sections).toEqual([
    { at: 0.25, label: 'Intro' },
    { at: 16.25, label: 'Hook' },
  ]);
  expect(
    parseGrid({ ...grid, phrases: { sections: [{ bar: -1, name: 'Bad' }] } }, 25).sections,
  ).toBeUndefined();
  expect(() => parseGrid({ ...grid, grid: { ...grid.grid, constant: false } }, 25)).toThrow();
});
