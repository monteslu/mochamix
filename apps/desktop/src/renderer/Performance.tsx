import { PAD_MODES } from './pad-modes.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  deck,
  DeckKeys as D,
  MASTER,
  MasterKeys as M,
  sampler,
  SamplerKeys as S,
  effectUnit,
  effectSlot,
  effectGroupEnableKey,
  NUM_SAMPLERS,
} from '@dj/control-bus';
import { EFFECT_CATALOG } from '@dj/audio-engine';
import { useDj } from './dj-context.js';
import { getDeckAudio } from './deck-audio.js';
import { getDeckTrack } from './deck-state.js';
import { position } from './Prepare.js';
import { excerpt, wave } from './booth-audio.js';
import { createPerformance } from './agent-performance.js';
import { save, saved } from './preparation.js';
import type { Run } from './Collection.js';

const names = ['Drums', 'Bass', 'Other', 'Vocals'],
  keys = [D.stemGain0, D.stemGain1, D.stemGain2, D.stemGain3];
type Pad = { channels: Float32Array[]; sampleRate: number; name: string; bpm: number };
type Fx = { name: string; effect: number; amount: number; mix: number };
const presets: Fx[] = [
  { name: 'Dub throw', effect: 1, amount: 0.68, mix: 0.42 },
  { name: 'Deep space', effect: 2, amount: 0.9, mix: 0.55 },
  { name: 'Chop', effect: 6, amount: 0.6, mix: 0.95 },
  { name: 'Crunch', effect: 9, amount: 0.48, mix: 0.36 },
];
function kit(i: number, sr: number) {
  const ch = new Float32Array(Math.floor(sr * 0.48));
  for (let j = 0; j < ch.length; j++) {
    const t = j / sr,
      noise = Math.random() * 2 - 1;
    ch[j] =
      0.6 *
      Math.exp(-t * [12, 22, 75, 12, 9, 9, 9, 9][i]!) *
      (i === 0
        ? Math.sin(310 * t + 38 * (1 - Math.exp(-35 * t)))
        : i < 4
          ? noise
          : Math.sin(2 * Math.PI * t * [220, 261.63, 329.63, 392][i - 4]!));
  }
  return {
    name: ['Kick', 'Snare', 'Hat', 'Wash', 'A', 'C', 'E', 'G'][i]!,
    channels: [ch, ch],
    sampleRate: sr,
    bpm: 0,
  };
}
async function stash(bank: number, data?: Record<number, Pad>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('mocha-samples', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('banks');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<Record<number, Pad>>((resolve, reject) => {
      const txn = db.transaction('banks', data ? 'readwrite' : 'readonly'),
        store = txn.objectStore('banks');
      const req = data ? store.put(data, bank) : store.get(bank);
      txn.oncomplete = () => resolve(data ?? req.result);
      txn.onabort = () => reject(txn.error);
    });
  } finally {
    db.close();
  }
}
export function Performance({ run }: { run: Run }) {
  const rt = useDj(),
    { engine, bus } = rt,
    perf = useMemo(() => createPerformance(bus, engine), [bus, engine]);
  const [d, select] = useState(0),
    g = deck(d + 1),
    [stem, part] = useState(-1),
    [start, from] = useState(0),
    [end, to] = useState(2),
    [pad, slot] = useState(0),
    [bank, page] = useState(0),
    [tempo, bpm] = useState(120),
    [running, play] = useState(false),
    [now, step] = useState(-1);
  const [pads, setPads] = useState<Record<number, Pad>>({}),
    [patterns, update] = useState(() => saved<Record<number, number>>('patterns', {})),
    latest = useRef(patterns);
  const [routine, type] = useState(() => saved('scratch', '1 150, -1 150 cut, 2 90, -2 90 cut')),
    [fx, setFx] = useState<Fx>({ name: '', effect: 1, mix: 0.5, amount: 0.5 }),
    [list, setList] = useState(() => saved('fx', presets));
  const [follow, link] = useState(false);
  const [custom, assign] = useState(() =>
    saved<Record<number, { mode: string; pad: number }>>('custom', {}),
  );
  const [mode, choose] = useState('hotcue'),
    [number, which] = useState(1);
  const [sounds, setSounds] = useState(() => saved<string[]>('sounds', ['A', 'B', 'C', 'D']));
  const index = bank * NUM_SAMPLERS;
  function trigger(i: number) {
    bus.set(sampler(i + 1), S.startPlay, 1);
  }
  function install(i: number, a: Pad) {
    engine.samplers!.load(i, a.channels, a.sampleRate, { bpm: a.bpm, name: a.name });
  }
  useEffect(() => {
    if (!running) return;
    let next = performance.now(),
      i = 0;
    const timer = setInterval(() => {
      const t = performance.now();
      if (t < next) return;
      for (let j = 0; j < NUM_SAMPLERS; j++)
        if ((latest.current[index + j] || 0) & (1 << i)) trigger(j);
      step(i);
      i = (i + 1) % 16;
      next = Math.max(t, next + 15000 / tempo);
    }, 6);
    return () => clearInterval(timer);
  }, [running, tempo, index, bus]);
  useEffect(() => {
    if (!follow) return;
    const old = bus.get(effectUnit(1), 'mix');
    const timer = setInterval(
      () => bus.set(effectUnit(1), 'mix', fx.mix * (1 - Math.abs(bus.get(MASTER, M.crossfader)))),
      30,
    );
    return () => {
      clearInterval(timer);
      bus.set(effectUnit(1), 'mix', old);
    };
  }, [follow, bus, fx.mix]);
  function apply(p: Fx) {
    const s = effectSlot(1, 1),
      u = effectUnit(1);
    bus.set(s, 'loaded_effect', p.effect);
    bus.set(s, 'enabled', 1);
    bus.set(u, 'mix', p.mix);
    bus.set(u, 'super1', p.amount);
    bus.set(u, effectGroupEnableKey(g), 1);
  }
  function switchBank(n: number) {
    play(false);
    page(n);
    if (engine.samplers)
      for (let i = 0; i < NUM_SAMPLERS; i++) {
        const a = pads[n * NUM_SAMPLERS + i];
        if (a) install(i, a);
        else bus.set(sampler(i + 1), S.eject, 1);
      }
  }
  return (
    <>
      <div className="box-row">
        {[0, 1].map((i) => (
          <button key={i} className={d === i ? 'on' : ''} onClick={() => select(i)}>
            Deck {i ? 'B' : 'A'}
          </button>
        ))}
        <button
          onClick={() =>
            run(async () => {
              const id = getDeckTrack(d).libraryId;
              if (!id) throw Error('Load a library track');
              rt.stemQueue.enqueue(id, { engine, d, position: () => position(rt, d) });
              return 'Queued separation';
            })
          }
        >
          Generate stems
        </button>
        <label key={d}>
          <input
            type="checkbox"
            defaultChecked={!!bus.get(g, D.stemEq)}
            onChange={(e) => bus.set(g, D.stemEq, Number(e.target.checked))}
          />{' '}
          EQ maps low / mid / high to bass / vocal / drums
        </label>
        <button
          onClick={() =>
            keys.forEach((k) => {
              bus.set(deck(1), k, 1);
              bus.set(deck(2), k, 1);
            })
          }
        >
          Reset stems
        </button>
      </div>
      <div className="box-row">
        {names.map((n, i) => (
          <label key={n}>
            {n} A
            <input
              type="range"
              min="0"
              max="1"
              step=".01"
              defaultValue=".5"
              onChange={(e) => {
                bus.set(deck(1), keys[i]!, 1 - +e.target.value);
                bus.set(deck(2), keys[i]!, +e.target.value);
              }}
            />
            B
          </label>
        ))}
      </div>
      <div className="box-row">
        <select value={stem} onChange={(e) => part(+e.target.value)}>
          {['Mix', ...names].map((s, i) => (
            <option key={s} value={i - 1}>
              {s}
            </option>
          ))}
        </select>
        <button onClick={() => from(position(rt, d))}>In</button>
        <input type="number" step=".01" value={start} onChange={(e) => from(+e.target.value)} />
        <button onClick={() => to(position(rt, d))}>Out</button>
        <input type="number" step=".01" value={end} onChange={(e) => to(+e.target.value)} />
        {[4, 8, 16, 32].map((n) => (
          <button key={n} onClick={() => to(start + (n * 60) / (bus.get(g, D.fileBpm) || tempo))}>
            {n} beats
          </button>
        ))}
        <button
          onClick={() => {
            from(0);
            to(bus.get(g, D.duration));
          }}
        >
          Full
        </button>
        <button
          onClick={() =>
            run(async () => {
              const a = excerpt(d, stem, start, end);
              return window.dj.saveRecording(wave(a.channels, a.sampleRate), 'wav');
            })
          }
        >
          Save WAV
        </button>
        <button
          onClick={() =>
            run(async () => {
              await rt.start();
              const a = {
                ...excerpt(d, stem, start, end),
                name: names[stem] || getDeckAudio(d)!.title,
                bpm: bus.get(g, D.fileBpm),
              };
              install(pad, a);
              setPads({ ...pads, [index + pad]: a });
            })
          }
        >
          Assign pad {pad + 1}
        </button>
      </div>
      <h3>16 steps · sample banks</h3>
      <div className="box-row">
        {[0, 1, 2, 3].map((n) => (
          <button key={n} className={bank === n ? 'on' : ''} onClick={() => switchBank(n)}>
            Bank {n + 1}
          </button>
        ))}
        <button
          onClick={() =>
            run(async () => {
              await rt.start();
              const out = { ...pads };
              for (let i = 0; i < 8; i++) {
                const a = kit(i, engine.audioContext!.sampleRate);
                install(i, a);
                out[index + i] = a;
              }
              setPads(out);
            })
          }
        >
          Load synth kit
        </button>
        <button
          onClick={() =>
            run(async () => {
              const selected = Object.fromEntries(
                Object.entries(pads).filter(([k]) => +k >= index && +k < index + NUM_SAMPLERS),
              );
              if (!Object.keys(selected).length) throw Error('Assign samples first');
              await stash(bank, selected);
              return 'Bank ' + (bank + 1) + ' saved on this device';
            })
          }
        >
          Store bank
        </button>
        <button
          onClick={() =>
            run(async () => {
              await rt.start();
              const selected = await stash(bank);
              if (!selected) throw Error('No stored samples in this bank');
              play(false);
              const out = { ...pads };
              for (let i = 0; i < NUM_SAMPLERS; i++) {
                const a = selected[index + i];
                if (a) {
                  install(i, a);
                  out[index + i] = a;
                } else {
                  bus.set(sampler(i + 1), S.eject, 1);
                  delete out[index + i];
                }
              }
              setPads(out);
              return 'Bank ' + (bank + 1) + ' restored';
            })
          }
        >
          Recall bank
        </button>
        <input
          type="number"
          value={tempo}
          onChange={(e) => bpm(Math.min(300, Math.max(30, +e.target.value)))}
        />{' '}
        BPM
        <button
          onClick={() =>
            run(async () => {
              await rt.start();
              play(!running);
              step(-1);
            })
          }
        >
          {running ? 'Stop pattern' : 'Play pattern'}
        </button>
        <button
          onClick={() =>
            bus.set(sampler(pad + 1), S.repeat, 1 - bus.get(sampler(pad + 1), S.repeat))
          }
        >
          Loop pad {pad + 1}
        </button>
        <button onClick={() => bus.set(sampler(pad + 1), S.stop, 1)}>Stop pad</button>
      </div>
      {Array.from({ length: NUM_SAMPLERS }, (_, i) => (
        <div className="steps" key={i}>
          <button
            className={pad === i ? 'on' : ''}
            onClick={() => {
              slot(i);
              trigger(i);
            }}
          >
            {pads[index + i]?.name.slice(0, 8) || 'Pad ' + (i + 1)}
          </button>
          {Array.from({ length: 16 }, (_, j) => (
            <button
              aria-label={'Pad ' + (i + 1) + ' step ' + (j + 1)}
              key={j}
              className={(patterns[index + i] || 0) & (1 << j) ? 'on' : ''}
              onClick={() => {
                const next = { ...patterns, [index + i]: (patterns[index + i] || 0) ^ (1 << j) };
                latest.current = next;
                update(next);
                save('patterns', next);
              }}
            >
              {now === j ? '▼' : '·'}
            </button>
          ))}
        </div>
      ))}
      <details>
        <summary>Custom performance page · {sounds[bank]}</summary>
        <div className="box-row">
          Name{' '}
          <input
            value={sounds[bank]}
            onChange={(e) => {
              const next = [...sounds];
              next[bank] = e.target.value;
              setSounds(next);
              save('sounds', next);
            }}
          />
          <select value={mode} onChange={(e) => choose(e.target.value)}>
            {PAD_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          <input
            type="number"
            min={1}
            max={8}
            value={number}
            onChange={(e) => which(Math.max(1, Math.min(8, +e.target.value)))}
          />
          <button
            onClick={() => {
              const next = { ...custom, [index + pad]: { mode, pad: number } };
              assign(next);
              save('custom', next);
            }}
          >
            Assign button {pad + 1}
          </button>
          <button
            disabled={stem < 0}
            onClick={() =>
              run(async () => {
                if (!pads[index + pad] || !bus.get(g, D.hasStems))
                  throw Error('Assign a pad and load a stem deck');
                const s = sampler(pad + 1);
                bus.set(s, S.syncEnabled, 1);
                bus.set(s, S.repeat, 1);
                bus.set(g, keys[stem]!, 0);
                trigger(pad);
              })
            }
          >
            Loop pad in place of stem
          </button>
          <button
            onClick={() => {
              bus.set(sampler(pad + 1), S.stop, 1);
              if (stem >= 0) bus.set(g, keys[stem]!, 1);
            }}
          >
            Restore part
          </button>
        </div>
        <div className="box-row">
          {Array.from({ length: 8 }, (_, i) => {
            const command = custom[index + i];
            return (
              <button
                className={pad === i ? 'on' : ''}
                key={i}
                onClick={() => {
                  slot(i);
                  if (command) run(() => perf.pads({ op: 'press', deck: d + 1, ...command }));
                }}
              >
                {i + 1} · {command ? command.mode + ' ' + command.pad : 'Assign'}
              </button>
            );
          })}
        </div>
      </details>
      <h3>Scratch · rate, milliseconds and optional cut</h3>
      <div className="box-row">
        <input style={{ flex: 1 }} value={routine} onChange={(e) => type(e.target.value)} />
        <button
          onClick={() =>
            run(async () => {
              const steps = routine.split(',').map((s) => {
                const [rate, ms, cut] = s.trim().split(/\s+/);
                return { rate: Number(rate), ms: Number(ms), cut: cut === 'cut' };
              });
              if (
                steps.length > 64 ||
                steps.some(
                  (s) =>
                    !Number.isFinite(s.rate) ||
                    Math.abs(s.rate) > 20 ||
                    !Number.isInteger(s.ms) ||
                    s.ms < 15 ||
                    s.ms > 4000,
                )
              )
                throw Error('Use speed and milliseconds per step, separated by commas');
              save('scratch', routine);
              await perf.scratch({ deck: d + 1, op: 'custom', steps, slip: true });
            })
          }
        >
          Save and scratch
        </button>
        <button onClick={() => run(() => perf.scratch({ deck: d + 1, op: 'stop' }))}>
          Release
        </button>
      </div>
      <h3>FX · unit 1</h3>
      <div className="box-row">
        {list.map((p) => (
          <button
            key={p.name}
            onClick={() => {
              setFx(p);
              apply(p);
            }}
          >
            {p.name}
          </button>
        ))}
        <label>
          <input type="checkbox" checked={follow} onChange={() => link(!follow)} /> Peak at
          crossfade center
        </label>
      </div>
      <div className="box-row">
        <select value={fx.effect} onChange={(e) => setFx({ ...fx, effect: +e.target.value })}>
          {EFFECT_CATALOG.map((n, i) => (
            <option key={n} value={i}>
              {n}
            </option>
          ))}
        </select>
        {(['amount', 'mix'] as const).map((k) => (
          <label key={k}>
            {k}
            <input
              type="range"
              min="0"
              max="1"
              step=".01"
              value={fx[k]}
              onChange={(e) => setFx({ ...fx, [k]: +e.target.value })}
            />
          </label>
        ))}
        <input
          placeholder="Preset name"
          value={fx.name}
          onChange={(e) => setFx({ ...fx, name: e.target.value })}
        />
        <button
          onClick={() => {
            apply(fx);
            if (fx.name) {
              const all = [...list.filter((x) => x.name !== fx.name), fx];
              setList(all);
              save('fx', all);
            }
          }}
        >
          Apply and save
        </button>
        <button
          onClick={() => {
            link(false);
            bus.set(effectUnit(1), effectGroupEnableKey(g), 0);
          }}
        >
          Bypass deck
        </button>
      </div>
    </>
  );
}
