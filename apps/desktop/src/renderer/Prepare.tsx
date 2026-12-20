import React, { useEffect, useRef, useState } from 'react';
import { localBar } from './smart-dj.js';
import { deck, DeckKeys as D, beatloopToggleKey, hotcuePositionKey } from '@dj/control-bus';
import { useDj, type DjRuntime } from './dj-context.js';
import { getDeckTrack, setDeckTrack, useDeckTrack } from './deck-state.js';
import { getDeckAudio } from './deck-audio.js';
import { applyAutoCues, rmsRange } from './auto-cues.js';
import {
  bars,
  sections,
  save,
  saved,
  marks,
  variableBars,
  learnedOffset,
  pair,
  type Anchor,
  type Mark,
} from './preparation.js';
import { audition, load, silence } from './booth-audio.js';
import type { Run } from './Collection.js';

const actions = [
  '',
  'Play',
  'Cue 1',
  '4 beat loop',
  'Mute vocal',
  'Restore vocal',
  'Censor',
  'Release',
  'Jump',
];
export function perform(rt: DjRuntime, d: number, m: Mark) {
  const b = rt.bus,
    g = deck(d + 1);
  switch (m.action) {
    case 'Play':
      b.set(g, D.play, 1);
      break;
    case 'Cue 1':
      {
        const pos = b.get(g, hotcuePositionKey(1));
        if (pos >= 0) b.set(g, D.playPosition, pos / b.get(g, D.trackSamples));
      }
      break;
    case '4 beat loop':
      b.set(g, beatloopToggleKey(4), 1);
      break;
    case 'Mute vocal':
    case 'Restore vocal':
      b.set(g, D.stemGain3, m.action === 'Mute vocal' ? 0 : 1);
      break;
    case 'Censor':
    case 'Release':
      b.set(g, D.reverseRoll, m.action === 'Censor' ? 1 : 0);
      break;
    case 'Jump':
      if (m.end != null)
        b.set(g, D.playPosition, Math.min(1, Math.max(0, m.end / b.get(g, D.duration))));
      break;
  }
}
export function position(rt: DjRuntime, d: number) {
  const g = deck(d + 1);
  return rt.bus.get(g, D.duration) * rt.bus.get(g, D.playPosition);
}
type Armed = { source: number; track: number | null; dest: number | null; mark: Mark };
const pending = new Map<number, Armed>();
const stabilize = new Map<number, number>();
export function Meter({ d }: { d: number }) {
  const rt = useDj(),
    [meter, text] = useState('');
  useEffect(() => {
    const timer = setInterval(() => {
      const audio = getDeckAudio(d),
        t = position(rt, d);
      if (!audio) {
        text('');
        return;
      }
      const list = bars(rt.bus, d),
        i = list.findLastIndex((x) => x <= audio.sampleRate * t),
        next = pending.get(d);
      text(
        (i < 0
          ? 'Pre-roll'
          : 8 -
            (i % 8) +
            ' bars left · ' +
            (marks(d).findLast((x) => x.at <= t)?.label || 'Intro')) +
          (next
            ? ' · ' +
              next.mark.action +
              ' at ' +
              next.mark.at.toFixed(1) +
              's on ' +
              (next.source ? 'B' : 'A')
            : ''),
      );
    }, 150);
    return () => clearInterval(timer);
  }, [rt, d]);
  return <small>{meter}</small>;
}
export function useTimeline(rt: DjRuntime) {
  useEffect(() => {
    const prev = [-1, -1],
      ids = [-1, -1],
      fired = new WeakSet<Mark>(),
      schedules: Mark[][] = [[], []];
    function refresh() {
      ids.fill(-1);
    }
    window.addEventListener('boothMarks', refresh);
    const timer = setInterval(() => {
      for (const d of [0, 1]) {
        const id = getDeckTrack(d).libraryId,
          t = position(rt, d);
        const next = pending.get(d),
          g = deck(d + 1);
        if (next) {
          if (next.track !== getDeckTrack(next.source).libraryId || next.dest !== id)
            pending.delete(d);
          else if (position(rt, next.source) >= next.mark.at) {
            pending.delete(d);
            perform(rt, d, next.mark);
          }
        }
        if (stabilize.has(d)) {
          const a = getDeckAudio(d),
            bpm = rt.bus.get(g, D.fileBpm);
          const local =
            a && localBar(getDeckTrack(d).downbeatFrames, t * a.sampleRate, a.sampleRate, bpm);
          if (stabilize.get(d) !== id) {
            stabilize.delete(d);
            rt.bus.set(g, D.rateRatioOverride, 0);
          } else rt.bus.set(g, D.rateRatioOverride, local ? bpm / local.bpm : 0);
        }
        if (!id) {
          ids[d] = -1;
          continue;
        }
        if (ids[d] !== id) {
          ids[d] = id;
          prev[d] = t - 0.03;
          schedules[d] = marks(d);
          continue;
        }
        if (
          t >= prev[d]! &&
          t - prev[d]! < 0.4 &&
          rt.bus.get(deck(d + 1), D.play) &&
          saved('automation', false)
        ) {
          for (const m of schedules[d]!)
            if (m.action && m.at > prev[d]! && m.at <= t && !fired.has(m)) {
              if (m.action === 'Jump') fired.add(m);
              perform(rt, d, m);
            }
        }
        prev[d] = t;
      }
    }, 25);
    return () => {
      clearInterval(timer);
      window.removeEventListener('boothMarks', refresh);
    };
  }, [rt]);
}
function Strip({
  d,
  point,
  pick,
  items,
}: {
  d: number;
  point: number;
  pick: (v: number) => void;
  items: Mark[];
}) {
  const ref = useRef<HTMLCanvasElement>(null),
    a = getDeckAudio(d),
    track = useDeckTrack(d);
  useEffect(() => {
    const c = ref.current!,
      ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    if (!a) return;
    for (let i = 0; i < c.width; i++) {
      const x = (i * a.frames) / c.width,
        y = ((i + 1) * a.frames) / c.width,
        h = Math.min(30, 100 * rmsRange(a.mix, x, y));
      ctx.fillStyle = d ? '#faab73' : '#60d6db';
      ctx.fillRect(i, 48 - h, 1, 2 * h);
      if (a.stems) {
        ctx.fillStyle = '#ed86d7';
        ctx.fillRect(i, 96, 1, -Math.min(15, 90 * rmsRange(a.stems[3]!, x, y)));
      }
    }
    ctx.font = '14px system-ui';
    for (const m of items) {
      const x = (m.at * a.sampleRate * c.width) / a.frames;
      ctx.fillStyle = '#bdd1eb';
      ctx.fillRect(x, 16, 1, 80);
      ctx.fillText(m.label, x + 3, 14);
    }
    ctx.fillStyle = 'white';
    ctx.fillRect((point * a.sampleRate * c.width) / a.frames, 0, 2, 96);
  }, [a, items, point]);
  return (
    <>
      <strong>
        {d ? 'B' : 'A'} · {track.title || 'Empty'}
      </strong>
      <canvas
        ref={ref}
        width={1200}
        height={96}
        onPointerMove={(e) => {
          if (e.buttons === 1 && a)
            pick(
              Math.round(
                (((100 * e.nativeEvent.offsetX) / e.currentTarget.clientWidth) * a.frames) /
                  a.sampleRate,
              ) / 100,
            );
        }}
        onClick={(e) =>
          a &&
          pick(
            Math.round(
              (((100 * e.nativeEvent.offsetX) / e.currentTarget.clientWidth) * a.frames) /
                a.sampleRate,
            ) / 100,
          )
        }
      />
    </>
  );
}
export function Prepare({ run }: { run: Run }) {
  const rt = useDj(),
    { bus } = rt,
    [d, select] = useState(0),
    g = deck(d + 1),
    a = useDeckTrack(0),
    b = useDeckTrack(1),
    id = (d ? b : a).libraryId;
  const [natural, strategy] = useState(false),
    [points, set] = useState([0, 0]),
    [seconds, fade] = useState(8),
    [label, name] = useState('Drop'),
    [action, choose] = useState(''),
    [end, target] = useState(0),
    [tempo, bpm] = useState(120),
    [offset, shift] = useState(() => saved('offset', 0)),
    [labels, filter] = useState(() => saved('labels', '')),
    [revision, refresh] = useState(0);
  const point = points[d]!,
    items = React.useMemo(() => [marks(0), marks(1)], [revision, a.libraryId, b.libraryId]);
  function write(ms: Mark[]) {
    save(
      'marks/' + id,
      ms.sort((x, y) => x.at - y.at),
    );
    refresh((x) => x + 1);
    window.dispatchEvent(new Event('boothMarks'));
  }
  function pick(i: number, v: number) {
    select(i);
    set((old) => old.map((n, j) => (i === j ? v : n)));
  }
  useEffect(() => {
    const p = pair(0, 1);
    set([p?.out ?? 0, p?.into ?? 0]);
    fade(p?.seconds ?? 8);
    strategy(p?.strategy === 'natural');
  }, [a.libraryId, b.libraryId]);
  async function grid(clear = false) {
    const audio = getDeckAudio(d);
    if (!audio || !id || tempo < 20 || tempo > 400)
      throw Error('Select a library track and BPM between 20 and 400');
    let grid: Anchor[] = JSON.parse((await window.dj.settingsGet('grid:' + id)) || '[]');
    grid = clear
      ? []
      : [
          ...grid.filter((x) => Math.abs(x.startSec - point) > 0.01),
          { startSec: point, bpm: tempo },
        ].sort((a, b) => a.startSec - b.startSec);
    await window.dj.settingsSet('grid:' + id, JSON.stringify(grid));
    if (getDeckAudio(d) !== audio) return;
    const db = variableBars(grid, audio);
    setDeckTrack(d, { downbeatFrames: db.length ? db : null });
    rt.engine.setBeatMap(d, db);
    if (grid.length) {
      const firstBeatFrame = Math.round(grid[0]!.startSec * audio.sampleRate);
      bus.set(g, D.fileBpm, grid[0]!.bpm);
      bus.set(g, D.firstBeatFrame, firstBeatFrame);
      await window.dj.librarySetAnalysis(id, {
        bpm: grid[0]!.bpm,
        firstBeatFrame,
        bpmLocked: 1,
        downbeats: new Uint8Array(db.buffer),
      });
    } else await window.dj.librarySetAnalysis(id, { bpmLocked: 0, downbeats: new Uint8Array(0) });
    return grid.length + ' grid anchors';
  }
  async function learn() {
    const samples: number[] = [];
    for (const t of await window.dj.libraryQuery({ limit: 200 })) {
      if (!t.bpm || t.firstBeatFrame < 0) continue;
      const c = (await window.dj.libraryGetCues(t.id)).find((c) => c.hotcue === 0);
      if (c)
        samples.push(
          ((c.position - t.firstBeatFrame) * t.bpm) /
            240 /
            (rt.engine.audioContext?.sampleRate || 48000),
        );
    }
    if (!samples.length) throw Error('No first hotcues and grids found in the first 200 tracks');
    shift(learnedOffset(samples));
    return 'Median first hotcue from ' + samples.length + ' tracks';
  }
  function align() {
    const f = bars(bus, 1 - d),
      to = bars(bus, d),
      audio = getDeckAudio(1 - d),
      dst = getDeckAudio(d);
    if (!f.length || !to.length || !audio || !dst) throw Error('Both tracks need beat grids');
    const frame = position(rt, 1 - d) * audio.sampleRate,
      i = Math.max(
        0,
        f.findLastIndex((x) => x <= frame),
      ),
      j = Math.max(
        0,
        to.findLastIndex((x) => x <= point * dst.sampleRate),
      ),
      k = j - (j % 8) + (i % 8);
    if (to[k] == null) throw Error('Incomplete destination phrase');
    const frac = (frame - f[i]!) / ((f[i + 1] ?? f[i]! + 1) - f[i]!);
    bus.set(g, D.playPosition, (to[k]! + frac * ((to[k + 1] ?? to[k]!) - to[k]!)) / dst.frames);
    bus.set(g, D.beatsync, 1);
  }
  return (
    <>
      {[0, 1].map((i) => (
        <div key={i}>
          <Strip d={i} point={points[i]!} items={items[i]!} pick={(v) => pick(i, v)} />
          <div className="box-row">
            <button className={i === d ? 'on' : ''} onClick={() => select(i)}>
              Edit {i ? 'B' : 'A'}
            </button>
            <input
              aria-label={'Seconds ' + i}
              type="number"
              min="0"
              step=".01"
              value={points[i]}
              onChange={(e) => pick(i, +e.target.value)}
            />
            s
            <Meter d={i} />
            <button onClick={() => pick(i, position(rt, i))}>Use playhead</button>
            <button
              onClick={() =>
                bus.set(
                  deck(i + 1),
                  D.playPosition,
                  points[i]! / (bus.get(deck(i + 1), D.duration) || 1),
                )
              }
            >
              Seek
            </button>
            <button
              disabled={!getDeckTrack(i).libraryId}
              onClick={() => run(() => load(rt, 1 - i, getDeckTrack(i).libraryId!, true))}
            >
              Clone to {i ? 'A' : 'B'}
            </button>
          </div>
        </div>
      ))}
      <div className="box-row">
        A → B{' '}
        <label>
          Overlap{' '}
          <input
            type="number"
            value={seconds}
            min="1"
            max="90"
            onChange={(e) => fade(Math.min(90, Math.max(1, +e.target.value)))}
          />{' '}
          s
        </label>
        <label>
          <input type="checkbox" checked={natural} onChange={() => strategy(!natural)} /> Keep
          original tempo
        </label>
        <button onClick={() => set([0, 0])}>Reset</button>
        <button
          onClick={() =>
            run(() => {
              const parts = points.map((start, i) => ({ start, audio: getDeckAudio(i)! }));
              if (parts.some((p) => !p.audio)) throw Error('Load both decks');
              audition(rt, parts, seconds);
            })
          }
        >
          Rehearse in PFL
        </button>
        <button onClick={silence}>Stop PFL</button>
        <button
          disabled={!a.libraryId || !b.libraryId}
          onClick={() =>
            run(async () => {
              if (points.some((p, i) => p < 0 || p + seconds > bus.get(deck(i + 1), D.duration)))
                throw Error('Overlap exceeds track');
              save('pair/' + a.libraryId + '/' + b.libraryId, {
                out: points[0],
                into: points[1],
                seconds,
                strategy: natural ? 'natural' : 'smart',
              });
              return 'Auto DJ mix points saved';
            })
          }
        >
          Save pair
        </button>
        <button onClick={() => save('pair/' + a.libraryId + '/' + b.libraryId, null)}>
          Unlink
        </button>
        <button onClick={() => run(align)}>Align 8 bars to other deck</button>
      </div>
      <h3>Sections and actions · {d ? 'B' : 'A'}</h3>
      <div className="box-row">
        <button
          disabled={!id}
          onClick={() =>
            write([
              ...items[d]!,
              ...sections(bus, d).filter((m) => !items[d]!.some((x) => x.at === m.at)),
            ])
          }
        >
          Detect sections
        </button>
        <input
          value={label}
          onChange={(e) => name(e.target.value)}
          placeholder="Section or lyric"
        />
        <select value={action} onChange={(e) => choose(e.target.value)}>
          {actions.map((x) => (
            <option key={x} value={x}>
              {x || 'Label only'}
            </option>
          ))}
        </select>
        {action === 'Jump' && (
          <label>
            To second <input type="number" value={end} onChange={(e) => target(+e.target.value)} />
          </label>
        )}
        <button
          disabled={!action || !id}
          onClick={() =>
            run(async () => {
              const source = action === 'Play' ? 1 - d : d;
              if (!getDeckTrack(source).libraryId || point > bus.get(deck(source + 1), D.duration))
                throw Error('Load the clock deck and choose a time inside it');
              if (point <= position(rt, source))
                throw Error('Choose a future time on the clock deck');
              pending.set(d, {
                source,
                track: getDeckTrack(source).libraryId,
                dest: id,
                mark: { label, action, at: point, end },
              });
              return 'Armed on ' + (source ? 'B' : 'A') + ' at ' + point.toFixed(1) + 's';
            })
          }
        >
          Arm once · Play uses opposite clock
        </button>
        <button onClick={() => pending.delete(d)}>Cancel</button>
        <button
          disabled={!id || items[d]!.some((x) => x.locked && x.at === point)}
          onClick={() =>
            write([...items[d]!.filter((m) => m.at !== point), { label, action, at: point, end }])
          }
        >
          Set at cursor
        </button>
        <button
          onClick={() => {
            const start = bars(bus, d)
              .filter((_, i) => i % 8 === 0)
              .find((x) => x > position(rt, d) * (getDeckAudio(d)?.sampleRate || 1));
            if (start) pick(d, start / getDeckAudio(d)!.sampleRate);
          }}
        >
          Next phrase
        </button>
        <label>
          <input
            type="checkbox"
            defaultChecked={saved('automation', false)}
            onChange={(e) => save('automation', e.target.checked)}
          />{' '}
          Run marker actions on playback
        </label>
      </div>
      <div className="box-row">
        {items[d]!.map((m, i) => (
          <div key={i}>
            <button
              onClick={() => {
                pick(d, m.at);
                name(m.label);
                choose(m.action || '');
                target(m.end || 0);
              }}
            >
              {m.at.toFixed(1)} {m.label} {m.action}
            </button>
            <button
              onClick={() =>
                write(items[d]!.map((x) => (x === m ? { ...x, locked: !x.locked } : x)))
              }
            >
              {m.locked ? 'Unlock' : 'Lock'}
            </button>
            <button disabled={m.locked} onClick={() => write(items[d]!.filter((x) => x !== m))}>
              ×
            </button>
          </div>
        ))}
      </div>
      <div className="box-row">
        Record actions
        {['Cue 1', 'Censor', 'Release', 'Mute vocal', 'Restore vocal'].map((action) => (
          <button
            key={action}
            disabled={!id}
            onClick={() => {
              const m = { at: position(rt, d), label: action, action };
              write([...items[d]!, m]);
              perform(rt, d, m);
            }}
          >
            {action}
          </button>
        ))}
        <button
          disabled={!id}
          onClick={() =>
            run(async () => {
              if (stabilize.has(d)) {
                stabilize.delete(d);
                bus.set(g, D.rateRatioOverride, 0);
                return 'Free tempo';
              }
              stabilize.set(d, id!);
              bus.set(g, D.keylock, 1);
              return 'Stabilizing grid tempo';
            })
          }
        >
          Toggle stable tempo
        </button>
      </div>
      <div className="box-row">
        Grid <input type="number" value={tempo} onChange={(e) => bpm(+e.target.value)} /> BPM{' '}
        <button onClick={() => run(() => grid())}>Anchor at cursor</button>
        <button onClick={() => run(() => grid(true))}>Clear anchors</button>
        <label>
          <input
            type="checkbox"
            defaultChecked={saved('normalize', false)}
            onChange={(e) => save('normalize', e.target.checked)}
          />{' '}
          ReplayGain on load · RMS fallback
        </label>
      </div>
      <div className="box-row">
        Auto cues{' '}
        <input
          placeholder="All or Drop, Intro, Outro…"
          value={labels}
          onChange={(e) => filter(e.target.value)}
        />
        <input type="number" value={offset} onChange={(e) => shift(+e.target.value)} /> bars
        <button onClick={() => run(learn)}>Learn offset</button>
        <button
          onClick={() =>
            run(async () => {
              save('offset', offset);
              save('labels', labels);
              return applyAutoCues(bus, d, offset, labels).length + ' cues placed';
            })
          }
        >
          Apply to empty slots
        </button>
      </div>
    </>
  );
}
