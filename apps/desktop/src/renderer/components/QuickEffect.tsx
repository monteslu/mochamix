/**
 * QuickEffect — the per-deck filter super-knob (Mixxx QuickEffect). One knob sweeps
 * lowpass → neutral → highpass via the metaknob link math. Like VirtualDJ / rekordbox color
 * FX, the knob is self-enabling: at the center detent the filter is bypassed, turning it
 * off-center engages it. No separate toggle button. Bound to quickeffect_super1 +
 * quickeffect_enabled (we drive `enabled` from the knob position).
 */

import { useEffect } from 'react';
import { deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { useControl } from '../dj-context.js';
import { Knob } from './Knob.js';

// Knob center is 0.5; treat a small band around it as "off" (bypassed) so the detent is a
// real dead zone, not a hair-trigger.
const CENTER = 0.5;
const DEADZONE = 0.02;

export function QuickEffect({ deckIndex }: { deckIndex: number }): React.JSX.Element {
  const g = deckGroup(deckIndex + 1);
  const [superVal] = useControl(g, DeckKeys.quickEffectSuper);
  const [, setEnabled] = useControl(g, DeckKeys.quickEffectEnabled);

  // Engage the filter whenever the knob is away from center; bypass at the detent.
  useEffect(() => {
    setEnabled(Math.abs(superVal - CENTER) > DEADZONE ? 1 : 0);
  }, [superVal, setEnabled]);

  return (
    <div className="quick-effect">
      <Knob
        group={g}
        ckey={DeckKeys.quickEffectSuper}
        label="FILTER"
        min={0}
        max={1}
        center={0.5}
        hint="Filter: left = low-pass, right = high-pass, center = off"
      />
    </div>
  );
}
