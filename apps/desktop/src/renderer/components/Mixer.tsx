/**
 * Mixer — the center section, modeled on Mixxx's mixer (see manual screenshot):
 * two channel strips (one per deck) flanking center VU meters, with the crossfader
 * across the bottom. Each strip: gain/trim knob → 3-band EQ (HI/MID/LOW) → filter
 * (quick-effect) knob → tall vertical volume fader → PFL. The EQ lives HERE (not on
 * the decks), matching Mixxx — the decks hold transport/cues/loops/waveform.
 */

import { NUM_DECKS } from '../deck-count.js';
import { useEffect } from 'react';
import { MASTER, MasterKeys, deck as deckGroup, DeckKeys } from '@dj/control-bus';
import { useControl, useDj } from '../dj-context.js';
import { Knob } from './Knob.js';
import { VuMeterBar } from './VuMeterBar.js';
import { QuickEffect } from './QuickEffect.js';

/** One channel strip: GAIN + EQ + filter cluster, then the volume fader, headphone below. */
function ChannelStrip({ deckIndex }: { deckIndex: number }): React.JSX.Element {
  const g = deckGroup(deckIndex + 1);
  const [vol, setVol] = useControl(g, DeckKeys.volume);
  const [pfl, setPfl] = useControl(g, DeckKeys.pfl);
  const accent = deckIndex === 0 ? 'a' : 'b';

  return (
    <div className={`chan chan-${accent}`}>
      <div className="chan-body">
        <div className="chan-knobs">
          <Knob group={g} ckey={DeckKeys.pregain} label="GAIN" min={0} max={4} center={1} size={34} hint="Gain / trim" />
          <Knob group={g} ckey={DeckKeys.eqHigh} label="HI" min={0} max={4} center={1} size={34} hint="High EQ (treble)" />
          <Knob group={g} ckey={DeckKeys.eqMid} label="MID" min={0} max={4} center={1} size={34} hint="Mid EQ" />
          <Knob group={g} ckey={DeckKeys.eqLow} label="LOW" min={0} max={4} center={1} size={34} hint="Low EQ (bass)" />
          <QuickEffect deckIndex={deckIndex} />
        </div>
        <div className="chan-fadercol">
          <input
            type="range"
            className="vfader chan-fader"
            min={0}
            max={1}
            step={0.005}
            value={vol}
            onChange={(e) => setVol(Number(e.target.value))}
            title={`Channel ${deckIndex + 1} volume fader`}
          />
          <button
            className={`pfl-btn chan-pfl ${pfl > 0.5 ? 'active' : ''}`}
            onClick={() => setPfl(pfl > 0.5 ? 0 : 1)}
            title="Headphone cue (PFL)"
          >
            🎧
          </button>
        </div>
      </div>
    </div>
  );
}

export function Mixer(): React.JSX.Element {
  const { bus } = useDj();
  const [xfader, setXfader] = useControl(MASTER, MasterKeys.crossfader);

  // Odd decks left, even decks right (Mixxx 4-deck default) so the crossfader blends them.
  useEffect(() => {
    for (let d = 1; d <= NUM_DECKS; d++) bus.set(deckGroup(d), DeckKeys.orientation, d % 2 === 1 ? 0 : 2);
  }, [bus]);

  return (
    <section className="mixer" aria-label="Mixer">
      {/* MAIN output gain lives in the titlebar (Mixxx-style — keeps it out of the
          channel-strip stack so the mixer panel stays short). */}
      <div className="mixer-strips">
        {/* 4 decks: 3 1 | 2 4 (Mixxx order: the main pair sits next to the meters) */}
        {NUM_DECKS === 4 && <ChannelStrip deckIndex={2} />}
        <ChannelStrip deckIndex={0} />
        <div className="mixer-vus">
          <VuMeterBar deckIndex={0} />
          <VuMeterBar deckIndex={1} />
        </div>
        <ChannelStrip deckIndex={1} />
        {NUM_DECKS === 4 && <ChannelStrip deckIndex={3} />}
      </div>

      <div className="mixer-bottom">
        <div className="mixer-xfader">
          <span className="xfader-end a">1</span>
          <input
            type="range"
            min={-1}
            max={1}
            step={0.001}
            value={xfader}
            onChange={(e) => setXfader(Number(e.target.value))}
            className="xfader-slider"
            onDoubleClick={() => setXfader(0)}
            title="Crossfader: blends deck 1 and deck 2. Double-click to center."
          />
          <span className="xfader-end b">2</span>
        </div>
      </div>
    </section>
  );
}
