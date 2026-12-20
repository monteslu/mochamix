import React, { useState, useEffect } from 'react';
import { deck, DeckKeys as D, MASTER, MasterKeys as M, InputKeys as I } from '@dj/control-bus';
import { useDj, useControlValue } from './dj-context.js';
import { useDeckTrack } from './deck-state.js';
import { saved, save } from './preparation.js';
import type { Run } from './Collection.js';
type Skin = { accent: string; bg: string; panel: string; text: string };
const base: Skin = { accent: '#e0a44a', bg: '#0f0c08', panel: '#1b160f', text: '#f0e6d6' };
function Deck({ d }: { d: number }) {
  const { bus } = useDj(),
    g = deck(d + 1),
    track = useDeckTrack(d),
    playing = useControlValue(g, D.play),
    pos = useControlValue(g, D.playPosition);
  return (
    <div style={{ flex: 1 }}>
      <h3>
        {d ? 'B' : 'A'} · {track.title || 'Load from Collection'}
      </h3>
      <input
        aria-label={'Position ' + d}
        style={{ width: '100%' }}
        type="range"
        min="0"
        max="1"
        step=".001"
        value={pos}
        onChange={(e) => bus.set(g, D.playPosition, +e.target.value)}
      />
      <div className="box-row">
        {[
          [D.play, playing ? 'Pause' : 'Play'],
          [D.cueGoto, 'Cue'],
          [D.beatsync, 'Sync'],
        ].map(([key, text]) => (
          <button
            key={key}
            style={{ fontSize: 22 }}
            disabled={!track.title}
            onClick={() => bus.set(g, key!, key === D.play ? 1 - playing : 1)}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}
export function Setup({ run }: { run: Run }) {
  const { start, engine, bus, controllers, recording } = useDj(),
    [skin, edit] = useState(() => saved<Skin>('skin', base)),
    [active, use] = useState(() => saved('customSkin', false)),
    [sends, set] = useState<string[]>([]),
    [devices, list] = useState<string[]>([]);
  const f = useControlValue(MASTER, M.crossfader);
  useEffect(() => {
    const root = document.querySelector<HTMLElement>('.app');
    for (const k of Object.keys(base) as (keyof Skin)[]) {
      if (active && /^#[0-9a-f]{6}$/i.test(skin[k])) root?.style.setProperty('--' + k, skin[k]);
      else root?.style.removeProperty('--' + k);
    }
    save('customSkin', active);
    save('skin', skin);
  }, [active, skin]);
  function route(name: string, node?: AudioNode) {
    if (!node) return;
    const on = !sends.includes(name);
    engine.routeSend(node, 1, on);
    set(on ? [...sends, name] : sends.filter((x) => x !== name));
  }
  return (
    <>
      <div className="box-row">
        <Deck d={0} />
        <Deck d={1} />
      </div>
      <div className="box-row">
        A
        <input
          aria-label="Easy crossfade"
          style={{ flex: 1 }}
          type="range"
          min="-1"
          max="1"
          step=".01"
          value={f}
          onChange={(e) => bus.set(MASTER, M.crossfader, +e.target.value)}
        />
        B
      </div>
      <h3>Audio and MIDI</h3>
      <div className="box-row">
        <button
          onClick={() =>
            run(async () => {
              await start();
              const ports = await controllers.init();
              await controllers.autoConnect();
              list([...ports.inputs, ...(await engine.listOutputDevices()).map((d) => d.label)]);
              return 'Ready. Assign audio channels in Preferences.';
            })
          }
        >
          Detect controllers and audio
        </button>
        {devices.join(' · ')}
      </div>
      <div className="box-row">
        Record{' '}
        <select
          defaultValue={recording.source}
          onChange={(e) => (recording.source = e.target.value)}
        >
          <option value="master">Master</option>
          {engine.inputs
            ?.groups()
            .filter((c) => c.deviceId)
            .map((c) => (
              <option key={c.group}>{c.group}</option>
            ))}
        </select>
        <label>
          <input
            type="checkbox"
            defaultChecked={recording.split}
            onChange={(e) => (recording.split = e.target.checked)}
          />{' '}
          Also save WAV parts at track starts
        </label>
      </div>
      <div className="box-row">
        {engine.inputs
          ?.groups()
          .filter((c) => c.deviceId)
          .map((c) => (
            <div key={c.group}>
              {c.group}
              <label>
                <input
                  type="checkbox"
                  defaultChecked={!!bus.get(c.group, c.isMic ? I.talkover : I.mainMix)}
                  onChange={(e) =>
                    bus.set(c.group, c.isMic ? I.talkover : I.mainMix, Number(e.target.checked))
                  }
                />{' '}
                On air
              </label>
              <button
                className={sends.includes(c.group) ? 'on' : ''}
                onClick={() => route(c.group, engine.inputs?.tap(c.group))}
              >
                FX send
              </button>
            </div>
          ))}
      </div>
      <div className="box-row">
        Sampler sends · FX 1{' '}
        {Array.from({ length: 8 }, (_, i) => (
          <button
            key={i}
            className={sends.includes(String(i)) ? 'on' : ''}
            onClick={() => route(String(i), engine.samplers?.tap(i))}
          >
            {i + 1}
          </button>
        ))}
      </div>
      <h3>Custom colors</h3>
      <div className="box-row">
        <label>
          <input type="checkbox" checked={active} onChange={() => use(!active)} /> Override theme
        </label>
        {(Object.keys(base) as (keyof Skin)[]).map((k) => (
          <label key={k}>
            {k}{' '}
            <input
              type="color"
              value={skin[k]}
              onChange={(e) => edit({ ...skin, [k]: e.target.value })}
            />
          </label>
        ))}
        <a
          style={{ color: skin.accent }}
          href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(skin))}
          download="mochamix-skin.json"
        >
          Save colors
        </a>
        <input
          type="file"
          accept=".json"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file)
              run(async () => {
                if (file.size > 2048) throw Error('Invalid skin');
                const obj = JSON.parse(await file.text());
                if (!Object.keys(base).every((k) => /^#[0-9a-f]{6}$/i.test(obj[k])))
                  throw Error('Invalid colors');
                edit(obj);
                use(true);
              });
          }}
        />
      </div>
    </>
  );
}
