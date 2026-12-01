/**
 * FxRack: the on-screen effect rack (Mixxx's effect units). Four units; each routes any
 * deck through it (1 / 2 buttons), has the big FX knob (super1, the metaknob) and a dry/wet
 * MIX knob, and three slots with an effect picker, on/off, and the effect's own parameter
 * knobs. Everything is plain bus controls, so a controller and this panel stay in sync.
 * Time-based effects (echo, flanger, phaser, tremolo, gate, autopan) follow the routed
 * deck's tempo.
 */

import {
  effectUnit,
  effectSlot,
  effectGroupEnableKey,
  deck as deckGroup,
  EffectUnitKeys,
  EffectKeys,
  NUM_EFFECT_UNITS,
  EFFECT_SLOTS_PER_UNIT,
} from '@dj/control-bus';
import { EFFECT_CATALOG, getEffect } from '@dj/audio-engine';
import { useControl, NUM_DECKS } from '../dj-context.js';
import { Knob } from './Knob.js';

function DeckRoute({ unit, d }: { unit: number; d: number }): React.JSX.Element {
  const [on, set] = useControl(effectUnit(unit), effectGroupEnableKey(deckGroup(d + 1)));
  return (
    <button className={`tiny fx-route ${on > 0.5 ? 'active' : ''}`} onClick={() => set(on > 0.5 ? 0 : 1)} title={`Send deck ${d + 1} through FX ${unit}`}>
      {d + 1}
    </button>
  );
}

function Slot({ unit, slot }: { unit: number; slot: number }): React.JSX.Element {
  const sg = effectSlot(unit, slot);
  const [enabled, setEnabled] = useControl(sg, EffectKeys.enabled);
  const [loaded, setLoaded] = useControl(sg, EffectKeys.loadedEffect);
  const id = EFFECT_CATALOG[Math.round(loaded)] ?? EFFECT_CATALOG[0]!;
  const manifest = getEffect(id)?.manifest;
  const paramKeys = [EffectKeys.param1, EffectKeys.param2, EffectKeys.param3];
  return (
    <div className={`fx-slot ${enabled > 0.5 ? 'on' : ''}`}>
      <div className="fx-slot-head">
        <button className={`tiny fx-on ${enabled > 0.5 ? 'active' : ''}`} onClick={() => setEnabled(enabled > 0.5 ? 0 : 1)} title="Effect on/off">
          ⏻
        </button>
        <select value={Math.round(loaded)} onChange={(e) => setLoaded(Number(e.target.value))}>
          {EFFECT_CATALOG.map((e, i) => (
            <option key={e} value={i}>
              {getEffect(e)?.manifest.name ?? e}
            </option>
          ))}
        </select>
      </div>
      <div className="fx-params">
        {(manifest?.params ?? []).slice(0, 3).map((p, i) => (
          <Knob key={p.key} group={sg} ckey={paramKeys[i]!} label={p.label.replace(/ \(beats\)/, '')} min={0} max={1} center={0} size={26} hint={`${p.label}${p.defaultLink !== 'none' ? ' (follows the FX knob)' : ''}`} />
        ))}
      </div>
    </div>
  );
}

function Unit({ unit }: { unit: number }): React.JSX.Element {
  const ug = effectUnit(unit);
  return (
    <section className="fx-unit">
      <header>
        <span className="fx-name">FX {unit}</span>
        {Array.from({ length: NUM_DECKS }, (_, d) => (
          <DeckRoute key={d} unit={unit} d={d} />
        ))}
      </header>
      <div className="fx-unit-knobs">
        <Knob group={ug} ckey={EffectUnitKeys.super1} label="FX" min={0} max={1} center={0} size={34} hint="The FX knob (metaknob): sweeps every linked parameter" />
        <Knob group={ug} ckey={EffectUnitKeys.mix} label="MIX" min={0} max={1} center={0} size={34} hint="Dry/wet" />
      </div>
      {Array.from({ length: EFFECT_SLOTS_PER_UNIT }, (_, s) => (
        <Slot key={s} unit={unit} slot={s + 1} />
      ))}
    </section>
  );
}

export function FxRack({ onClose }: { onClose: () => void }): React.JSX.Element {
  return (
    <div className="fx-rack" role="dialog" aria-label="Effects">
      <div className="fx-rack-head">
        <span>Effects</span>
        <small>Route a deck (1 / 2), pick effects, turn FX and MIX. Delays and modulations follow the deck tempo.</small>
        <button className="tiny" onClick={onClose} aria-label="Close effects">
          ✕
        </button>
      </div>
      <div className="fx-units">
        {Array.from({ length: NUM_EFFECT_UNITS }, (_, u) => (
          <Unit key={u} unit={u + 1} />
        ))}
      </div>
    </div>
  );
}
