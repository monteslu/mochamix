/**
 * PadGrid — the performance-pad grid for a deck (Serato/rekordbox model): a row of mode
 * buttons + 8 pads whose meaning changes with the mode. Data-driven by pad-modes.ts, so
 * Stems / Hot Cue / Beat Loop / Beat Jump all share this one component. Replaces the old
 * hardcoded HotcueRow / LoopRow / StemRow.
 *
 * Stems mode is the headline: 4 colored stem pads (press = mute/unmute, shift = solo) + 4
 * combo pads (acapella/instrumental/…), collapsing the StemRow and reclaiming vertical space.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { loadSelectionToSampler } from '../library-selection.js';
import { grabToSampler } from '../sampler-loader.js';
import { useDj } from '../dj-context.js';
import { onFrame } from '../frame-loop.js';
import { PAD_MODES, type PadSpec, type PadActions } from '../pad-modes.js';
import { useDeckTrack } from '../deck-state.js';
import { cuePersistence } from '../cue-persistence.js';
import { ContextMenu, type ContextMenuState } from './ContextMenu.js';
import { usePrompt } from './PromptModal.js';

/** Re-render when any of the pad's watched controls change (frame-coalesced), returning the
 * pad's live lit state. */
function usePadActive(spec: PadSpec): boolean {
  const { bus } = useDj();
  const subscribe = useCallback(
    (onChange: () => void) => {
      let dirty = false;
      let unsubFrame: (() => void) | null = null;
      const schedule = () => {
        if (dirty) return;
        dirty = true;
        unsubFrame = onFrame(() => {
          dirty = false;
          unsubFrame?.();
          unsubFrame = null;
          onChange();
        });
      };
      const offs = spec.watch.map((w) => bus.connect(w.group, w.key, schedule));
      return () => {
        for (const off of offs) off();
        unsubFrame?.();
      };
    },
    [bus, spec],
  );
  // Snapshot = lit state + live color/label inputs, so a recolor/retype re-renders too.
  const snap = useSyncExternalStore(subscribe, () =>
    `${spec.isActive(bus) ? 1 : 0}|${spec.colorOf?.(bus) ?? ''}|${spec.labelOf ? spec.labelOf(bus, []) : ''}`,
  );
  return snap.startsWith('1');
}

function Pad({
  spec,
  deckIndex,
  onMenu,
}: {
  spec: PadSpec;
  deckIndex: number;
  onMenu: (e: React.MouseEvent, spec: PadSpec) => void;
}): React.JSX.Element {
  const { bus } = useDj();
  const active = usePadActive(spec);
  const { hotcueLabels } = useDeckTrack(deckIndex);
  // Pads act on pointer DOWN (no click latency, like hardware) and held pads (roll,
  // slicer, pad FX) undo on release, wherever the pointer is let go.
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (e.shiftKey && spec.shift) spec.shift(bus);
    else if (e.altKey && spec.alt) spec.alt(bus);
    else {
      spec.press(bus);
      if (spec.release) {
        const up = () => {
          spec.release!(bus);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
        };
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      }
    }
  };
  const color = spec.colorOf?.(bus) ?? spec.color;
  const label = spec.labelOf ? spec.labelOf(bus, hotcueLabels) : spec.label;
  return (
    <button
      className={`pad ${active ? 'active' : ''}`}
      style={color ? ({ '--pad': color } as React.CSSProperties) : undefined}
      onPointerDown={onPointerDown}
      onContextMenu={spec.menu ? (e) => onMenu(e, spec) : undefined}
      title={spec.title}
    >
      {label}
    </button>
  );
}

export function PadGrid({ deckIndex }: { deckIndex: number }): React.JSX.Element {
  const { bus } = useDj();
  const [modeId, setModeId] = useState(PAD_MODES[0]!.id);

  // Resolve the active mode; if it's unavailable for this deck (e.g. Stems on a non-stem
  // track), fall back to the first available so the grid is never empty/broken.
  const mode =
    PAD_MODES.find((m) => m.id === modeId && (!m.available || m.available(bus, deckIndex))) ??
    PAD_MODES.find((m) => !m.available || m.available(bus, deckIndex)) ??
    PAD_MODES[0]!;
  const pads = mode.pads(deckIndex);
  const [ctx, setCtx] = useState<ContextMenuState | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(t);
  }, [note]);
  const { prompt, modal } = usePrompt();
  const track = useDeckTrack(deckIndex);
  const { engine } = useDj();
  const actions: PadActions = {
    loadSelectionToSampler: (s) => {
      const ok = loadSelectionToSampler(s);
      if (!ok) setNote('Select a track in the library first');
      return ok;
    },
    grabToSampler: (d, stem, bars, s) => {
      try {
        const name = grabToSampler(engine, bus, d, stem, bars, s);
        setNote(`Sampler ${s + 1}: ${bars} bar${bars === 1 ? '' : 's'} of ${name}`);
      } catch (e) {
        setNote(String(e instanceof Error ? e.message : e));
      }
    },
    samplerName: (s) => engine.samplers?.name(s) ?? '',
    renameHotcue: (i) => {
      void prompt({
        title: `Name hot cue ${i + 1}`,
        initial: track.hotcueLabels[i] ?? '',
        placeholder: 'e.g. Drop, Vocal in, Breakdown',
        okLabel: 'Save',
      }).then((name) => {
        if (name != null) cuePersistence()?.setLabel(deckIndex, i, name);
      });
    },
  };
  const onMenu = (e: React.MouseEvent, spec: PadSpec) => {
    e.preventDefault();
    setCtx({ x: e.clientX, y: e.clientY, items: spec.menu!(bus, actions) });
  };

  return (
    <div className="pad-grid" aria-label={`Deck ${deckIndex + 1} performance pads`}>
      <div className="pad-modes" role="tablist">
        {PAD_MODES.map((m) => {
          const avail = !m.available || m.available(bus, deckIndex);
          return (
            <button
              key={m.id}
              className={`pad-mode ${m.id === mode.id ? 'active' : ''}`}
              disabled={!avail}
              onClick={() => setModeId(m.id)}
              title={avail ? m.hint : `${m.hint} (unavailable: load a stems track)`}
            >
              {m.label}
            </button>
          );
        })}
      </div>
      <div className="pads">
        {pads.map((spec, i) => (
          <Pad key={`${mode.id}-${i}`} spec={spec} deckIndex={deckIndex} onMenu={onMenu} />
        ))}
      </div>
      {note && (
        <div className="pad-note" onClick={() => setNote(null)}>
          {note}
        </div>
      )}
      <ContextMenu state={ctx} onClose={() => setCtx(null)} />
      {modal}
    </div>
  );
}
