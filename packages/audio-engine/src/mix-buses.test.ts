import { describe, it, expect } from 'vitest';
import { headMixGains, balanceGains } from './mix-buses.js';

describe('headMixGains (headphone main↔PFL crossfade)', () => {
  it('full main (-1): all main, no pfl', () => {
    const g = headMixGains(-1);
    expect(g.main).toBeCloseTo(1, 5);
    expect(g.pfl).toBeCloseTo(0, 5);
  });

  it('full PFL (+1): all pfl, no main', () => {
    const g = headMixGains(1);
    expect(g.main).toBeCloseTo(0, 5);
    expect(g.pfl).toBeCloseTo(1, 5);
  });

  it('center (0): equal power (both ~0.707)', () => {
    const g = headMixGains(0);
    expect(g.main).toBeCloseTo(Math.SQRT1_2, 5);
    expect(g.pfl).toBeCloseTo(Math.SQRT1_2, 5);
  });

  it('is equal-power: main^2 + pfl^2 == 1 across the range', () => {
    for (const mix of [-1, -0.5, 0, 0.3, 0.8, 1]) {
      const g = headMixGains(mix);
      expect(g.main * g.main + g.pfl * g.pfl).toBeCloseTo(1, 5);
    }
  });

  it('clamps out-of-range input', () => {
    expect(headMixGains(-2).main).toBeCloseTo(1, 5);
    expect(headMixGains(2).pfl).toBeCloseTo(1, 5);
  });
});

describe('balanceGains (master balance)', () => {
  it('center leaves both sides at unity', () => {
    expect(balanceGains(0)).toEqual({ left: 1, right: 1 });
  });
  it('full right silences left only', () => {
    expect(balanceGains(1)).toEqual({ left: 0, right: 1 });
  });
  it('half left attenuates right by half', () => {
    expect(balanceGains(-0.5)).toEqual({ left: 1, right: 0.5 });
  });
  it('clamps', () => {
    expect(balanceGains(-3)).toEqual({ left: 1, right: 0 });
  });
});

import { channelPairId, parseChannelPair } from './audio-output.js';
describe('channel-pair device ids (multi-output interfaces)', () => {
  it('round-trips', () => {
    expect(channelPairId(2)).toBe('default#3-4');
    expect(parseChannelPair('default#3-4')).toBe(2);
    expect(parseChannelPair('default#5-6')).toBe(4);
  });
  it('rejects anything else', () => {
    expect(parseChannelPair('default')).toBeNull();
    expect(parseChannelPair('default#3-5')).toBeNull();
    expect(parseChannelPair('abcdef')).toBeNull();
  });
});

import { counterpartDeck } from './crossfader.js';
describe('counterpartDeck (4-deck "other deck")', () => {
  const orient = (d: number) => (d % 2 === 0 ? 0 : 2); // 1,3 left; 2,4 right
  it('2 decks: the other one', () => {
    expect(counterpartDeck(0, 2, () => false, orient)).toBe(1);
    expect(counterpartDeck(1, 2, () => false, orient)).toBe(0);
  });
  it('4 decks: a playing deck on the opposite side wins', () => {
    expect(counterpartDeck(0, 4, (d) => d === 3, orient)).toBe(3);
    expect(counterpartDeck(2, 4, (d) => d === 1 || d === 0, orient)).toBe(1);
  });
  it('4 decks, nothing playing: the paired deck', () => {
    expect(counterpartDeck(2, 4, () => false, orient)).toBe(3);
    expect(counterpartDeck(3, 4, () => false, orient)).toBe(2);
  });
});
