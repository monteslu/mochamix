import { describe, it, expect } from 'vitest';
import { lightNotesForBeat, NOTE_BEAT, NOTE_BAR, NOTE_PHRASE } from './lighting-midi.js';

describe('MIDI for light', () => {
  it('beat, bar and phrase notes', () => {
    expect(lightNotesForBeat(0)).toEqual([NOTE_BEAT, NOTE_BAR, NOTE_PHRASE]);
    expect(lightNotesForBeat(1)).toEqual([NOTE_BEAT]);
    expect(lightNotesForBeat(4)).toEqual([NOTE_BEAT, NOTE_BAR]);
    expect(lightNotesForBeat(32)).toEqual([NOTE_BEAT, NOTE_BAR, NOTE_PHRASE]);
  });
});
