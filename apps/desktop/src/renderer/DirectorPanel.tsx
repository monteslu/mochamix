import { useEffect, useState } from 'react';
import { useDj } from './dj-context.js';
import type { Direction } from './director.js';
import type { Energy } from './smart-dj.js';
export function DirectorPanel() {
  const { autodj: d } = useDj();
  const [venue, V] = useState('Club'),
    [crowd, C] = useState(''),
    [minutes, M] = useState(45),
    [creative, F] = useState(false),
    [curve, E] = useState('steady,build,ease'),
    [report, R] = useState(''),
    [busy, B] = useState(false),
    [, refresh] = useState(0),
    [tempo, T] = useState(''),
    [bars, L] = useState(8);
  useEffect(() => d.onChange(() => refresh((x) => x + 1)), [d]);
  async function run(fn: () => Promise<unknown>) {
    B(true);
    try {
      const r = await fn();
      if (r && typeof r === 'object' && 'set' in r && 'shortfall' in r) {
        const x = r as {
          set: { stage: string; title: string; start: number }[];
          shortfall: number;
          seconds: number;
        };
        R(
          'Estimated ' +
            Math.round(x.seconds / 60) +
            ' min' +
            (x.shortfall ? ' · short ' + Math.ceil(x.shortfall / 60) + ' min' : '') +
            '\n' +
            x.set
              .map((t) => Math.floor(t.start / 60) + ' min · ' + t.stage + ' · ' + t.title)
              .join('\n'),
        );
      } else R(JSON.stringify(r, null, 2));
    } catch (e) {
      R(String(e));
    } finally {
      B(false);
    }
  }
  const direct = (request: Direction) => run(() => d.direct(request));
  const brief = { venue, crowd, minutes, creative, curve: curve.split(',') as Energy[] };
  return (
    <details>
      <summary>Set planner and live direction</summary>
      <fieldset disabled={busy}>
        <div className="box-row">
          <label>
            Venue <input value={venue} onChange={(e) => V(e.target.value)} />
          </label>
          <label>
            Crowd{' '}
            <input value={crowd} placeholder="Disco, funk" onChange={(e) => C(e.target.value)} />
          </label>
          <label>
            Minutes{' '}
            <input
              type="number"
              min="1"
              max="720"
              value={minutes}
              onChange={(e) => M(+e.target.value)}
            />
          </label>
          <select aria-label="Energy curve" value={curve} onChange={(e) => E(e.target.value)}>
            <option value="steady,build,ease">Warm up, peak, ease off</option>
            <option value="build,build,steady">Build and hold</option>
            <option value="steady">Steady</option>
            <option value="ease">Cool down</option>
          </select>
          <label>
            <input type="checkbox" checked={creative} onChange={(e) => F(e.target.checked)} />
            Mashups, rolls, filter and scratch
          </label>
        </div>
        <div className="box-row">
          <button onClick={() => direct({ op: 'plan', brief })}>Preview set</button>
          <button onClick={() => direct({ op: 'queue', brief })}>Replace Auto DJ queue</button>
          <button onClick={() => direct({ op: 'rehearse' })}>Rehearse silently</button>
        </div>
        <div className="box-row">
          <button onClick={() => direct({ op: 'feedback', rating: 1 })}>Working</button>
          <button onClick={() => direct({ op: 'feedback', rating: -1 })}>Change it</button>
          {(['ease', 'steady', 'build'] as const).map((energy) => (
            <button key={energy} onClick={() => direct({ op: 'feedback', energy })}>
              {energy}
            </button>
          ))}
          <button onClick={() => direct({ op: 'reset' })}>Forget set and taste</button>
        </div>
        {window.dj.liveLink && (
          <>
            <h4>Cheerion and phone</h4>
            <div className="box-row">
              <button onClick={() => run(() => d.link({ op: 'connect' }))}>Connect</button>
              <button onClick={() => run(() => d.link({ op: 'disconnect' }))}>Disconnect</button>
              {d.linkProject} · {d.linkStatus}
            </div>
            <div className="box-row">
              <label>
                Edit BPM{' '}
                <input
                  type="number"
                  placeholder="Auto"
                  value={tempo}
                  onChange={(e) => T(e.target.value)}
                />
              </label>
              <label>
                Mix bars{' '}
                <input
                  type="number"
                  min="1"
                  max="32"
                  value={bars}
                  onChange={(e) => L(+e.target.value)}
                />
              </label>
              <button
                disabled={!d.linkProject}
                onClick={() =>
                  run(() => d.link({ op: 'edit', bpm: tempo ? +tempo : undefined, bars }))
                }
              >
                Request gig edit
              </button>
            </div>
          </>
        )}
        {report && (
          <pre role="status" style={{ whiteSpace: 'pre-wrap', maxHeight: 142, overflow: 'auto' }}>
            {report}
          </pre>
        )}
      </fieldset>
    </details>
  );
}
