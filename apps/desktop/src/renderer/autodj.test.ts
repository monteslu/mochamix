import { describe, it, expect } from 'vitest';
import { transitionStartSec } from './autodj.js';

describe('Auto DJ transition point', () => {
  it('full track: transition_time before the end', () => {
    expect(transitionStartSec(0, 300, 16, {})).toBe(284);
  });
  it('fade at outro: the outro start marker, else as full track', () => {
    expect(transitionStartSec(1, 300, 16, { outroStartSec: 260 })).toBe(260);
    expect(transitionStartSec(1, 300, 16, {})).toBe(284);
  });
  it('skip silence: measured from the last audible sound', () => {
    expect(transitionStartSec(2, 300, 10, { outroEndSec: 292 })).toBe(282);
  });
  it('a negative time (pause) starts at the very end', () => {
    expect(transitionStartSec(0, 300, -3, {})).toBe(300);
  });
});
