/**
 * WaveformBand — the full-width scrolling waveforms across the top (Mixxx/Serato/
 * Traktor signature). Both decks' waveforms stacked + beat-aligned, each with a
 * fixed center playhead. Plus a thin full-track overview strip per deck. Reads
 * peaks from the deck-state store + position/bpm from the control bus, rendered
 * via rAF onto canvases (no React re-render per frame).
 */

import { NUM_DECKS } from '../deck-count.js';
import { memo, useEffect, useRef } from 'react';
import { MASTER, MasterKeys } from '@dj/control-bus';
import { useDeckTrack } from '../deck-state.js';
import { useDj } from '../dj-context.js';
import { WaveformLaneController, ZOOM_PRESETS } from '../waveform-lane.js';
import { applyWaveHeight, startWaveResize } from '../panel-sizes.js';

const isWeb = (window as unknown as { __DJ_WEB__?: boolean }).__DJ_WEB__ === true;

// Thin shell: mount a canvas, hand it to the controller (which owns all the GPU
// render logic + rAF loop). No render logic in the JSX.
const DeckLane = memo(function DeckLane({
  deckIndex,
  framesPerPx,
}: {
  deckIndex: number;
  framesPerPx: number;
}): React.JSX.Element | null {
  const { bus } = useDj();
  const track = useDeckTrack(deckIndex);
  const visible = !isWeb || !!track.peaks;
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    const ctrl = new WaveformLaneController(canvasRef.current, bus, deckIndex, framesPerPx);
    return () => ctrl.dispose();
  }, [bus, deckIndex, framesPerPx, visible]);

  if (!visible) return null;

  return (
    <div className={`wf-lane deck-${deckIndex % 2 === 0 ? 'a' : 'b'}`}>
      <canvas ref={canvasRef} className="wf-scroll" height={90} />
    </div>
  );
});

// Cycle through the fixed zoom presets (global; lower index = more zoomed in).
function ZoomControl(): React.JSX.Element {
  const { bus } = useDj();
  const nudge = (dir: -1 | 1) => {
    const cur = Math.round(bus.get(MASTER, MasterKeys.waveformZoom));
    const next = Math.max(0, Math.min(ZOOM_PRESETS.length - 1, cur + dir));
    bus.set(MASTER, MasterKeys.waveformZoom, next);
  };
  // scroll over the band zooms; +/- buttons too
  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    nudge(e.deltaY > 0 ? 1 : -1); // wheel down = zoom out
  };
  return (
    <div className="wf-zoom" onWheel={onWheel} title="Waveform zoom (scroll or +/-)">
      <button className="tiny" onClick={() => nudge(1)} aria-label="Zoom out">
        −
      </button>
      <span className="wf-zoom-label">zoom</span>
      <button className="tiny" onClick={() => nudge(-1)} aria-label="Zoom in">
        +
      </button>
    </div>
  );
}

export function WaveformBand(): React.JSX.Element {
  // Restore the persisted waveform height on mount.
  useEffect(() => {
    const app = document.querySelector('.app') as HTMLElement | null;
    if (app) applyWaveHeight(app);
  }, []);

  const onResize = (e: React.PointerEvent) => {
    const app = document.querySelector('.app') as HTMLElement | null;
    if (app) {
      e.preventDefault();
      startWaveResize(app, e.clientY);
    }
  };

  return (
    <section className="waveform-band" aria-label="Waveforms">
      <ZoomControl />
      {Array.from({ length: NUM_DECKS }, (_, d) => (
        <DeckLane key={d} deckIndex={d} framesPerPx={90} />
      ))}
      <span
        className="wf-resize"
        onPointerDown={onResize}
        title="Drag to resize the waveforms"
      />
    </section>
  );
}
