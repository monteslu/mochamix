/** "The other deck" for matching (key / grid / stem swap), 2- or 4-deck aware. */
import { counterpartDeck } from '@dj/audio-engine';
import { deck as deckGroup, DeckKeys, type ControlBus } from '@dj/control-bus';
import { NUM_DECKS } from './deck-count.js';

export function otherDeck(bus: ControlBus, d: number): number {
  return counterpartDeck(
    d,
    NUM_DECKS,
    (i) => bus.get(deckGroup(i + 1), DeckKeys.play) > 0.5,
    (i) => bus.get(deckGroup(i + 1), DeckKeys.orientation),
  );
}
