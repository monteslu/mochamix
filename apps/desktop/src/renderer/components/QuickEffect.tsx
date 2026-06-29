/**
 * QuickEffect — the per-deck FILTER knob (Mixxx QuickEffect / VirtualDJ color FX). A single
 * round knob: low-pass to the left, high-pass to the right, center detent = off. It is
 * self-enabling (no separate button): away from center engages the filter, at center it
 * bypasses. Bound to quickeffect_super1; we drive quickeffect_enabled from the knob position.
 */

import { useEffect } from 'react';
import { deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { useControl } from '../dj-context.js';
import { Knob } from './Knob.js';

const CENTER = 0.5;
const DEADZONE = 0.02; // small dead band at the detent so a centered knob is truly bypassed

export function QuickEffect({ deckIndex }: { deckIndex: number }): React.JSX.Element {
  const g = deckGroup(deckIndex + 1);
  const [superVal] = useControl(g, DeckKeys.quickEffectSuper);
  const [, setEnabled] = useControl(g, DeckKeys.quickEffectEnabled);

  // Engage the filter whenever the knob is off-center; bypass at the detent.
  useEffect(() => {
    setEnabled(Math.abs(superVal - CENTER) > DEADZONE ? 1 : 0);
  }, [superVal, setEnabled]);

  return (
    <Knob
      group={g}
      ckey={DeckKeys.quickEffectSuper}
      label="FILTER"
      min={0}
      max={1}
      center={0.5}
      size={34}
      hint="Filter: left = low-pass, right = high-pass, center = off"
    />
  );
}
