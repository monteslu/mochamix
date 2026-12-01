import { describe, it, expect } from 'vitest';
import { matchDevice } from './audio-routing.js';

const devs = [
  { deviceId: 'abc', label: 'USB Audio CODEC' },
  { deviceId: 'def', label: 'HDA Intel PCH' },
];

describe('matchDevice (restore saved output routing)', () => {
  it('keeps the same id when it still exists', () => {
    expect(matchDevice({ id: 'def', label: 'HDA Intel PCH' }, devs)).toBe('def');
  });
  it('falls back to the label when ids rotated', () => {
    expect(matchDevice({ id: 'old-id', label: 'USB Audio CODEC' }, devs)).toBe('abc');
  });
  it('returns null when the device is unplugged', () => {
    expect(matchDevice({ id: 'x', label: 'Traktor Audio 6' }, devs)).toBeNull();
  });
  it('default stays default', () => {
    expect(matchDevice({ id: 'default', label: '' }, devs)).toBe('default');
  });
});
