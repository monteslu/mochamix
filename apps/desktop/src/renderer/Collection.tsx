import { RuleTree } from './RuleTree.js';
import React, { useEffect, useState } from 'react';
import { useDj } from './dj-context.js';
import { scopeIds, empty, saved, save, matches, type Rule } from './preparation.js';
import type { LibTrack } from '../shared/ipc.js';
import { load, preview, silence } from './booth-audio.js';
export type Run = (f: () => Promise<unknown> | void) => void;
export function Collection({ run }: { run: Run }) {
  const rt = useDj(),
    [tracks, set] = useState<LibTrack[]>([]),
    [rule, edit] = useState(empty),
    [rules, update] = useState(() => saved<Rule[]>('rules', [])),
    [source, restrict] = useState(() => saved<Rule | null>('source', null)),
    [pinned, pin] = useState(() => saved<Rule | null>('pin', null)),
    [key, enter] = useState(''),
    [page, turn] = useState(0);
  const [live, view] = useState<{ name: string; tracks: string[]; playlists: string[] } | null>(
    null,
  );
  async function browse(op: 'browse' | 'refresh' | 'detach') {
    const data = await window.dj.booth!({ op });
    if (op === 'detach') view(null);
    else if (data) view(JSON.parse(data));
  }
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      void browse('refresh').catch(() => view(null));
    }, 6000);
    return () => clearInterval(timer);
  }, [live]);
  async function adopt(indices: number[]) {
    const result = await window.dj.booth!({
      op: 'adopt',
      indices,
      rate: rt.engine.audioContext?.sampleRate ?? 48000,
    });
    await refresh();
    return result;
  }
  const [options, lists] = useState<{ name: string; value: string }[]>([]),
    [scope, idsFor] = useState<Set<number> | null>(null),
    [other, otherIds] = useState<Set<number> | null>(null);
  const refresh = async () => {
    const [rows, crates, pls] = await Promise.all([
      window.dj.libraryQuery({ limit: 100000 }),
      window.dj.libraryCrates(),
      window.dj.libraryPlaylists(),
    ]);
    lists([
      ...crates.map((c) => ({ name: 'Crate / ' + c.name, value: 'crate/' + c.id })),
      ...pls.map((c) => ({ name: 'Playlist / ' + c.name, value: 'playlist/' + c.id })),
    ]);
    set(rows);
  };
  useEffect(() => {
    let current = true;
    void Promise.all([scopeIds(rule), scopeIds(pinned)]).then(([a, b]) => {
      if (current) {
        idsFor(a);
        otherIds(b);
      }
    });
    return () => {
      current = false;
    };
  }, [rule.scope, pinned, tracks]);
  useEffect(() => {
    run(refresh);
    const t = setInterval(() => run(refresh), 12000);
    return () => clearInterval(t);
  }, []);
  function store(rs: Rule[]) {
    update(rs);
    save('rules', rs);
  }
  const rows = tracks.filter((t) => (!rule.scope || scope?.has(t.id)) && matches(t, rule)),
    desktop = window.dj.booth;
  function list(all: LibTrack[], offset: number) {
    return (
      <div className="box-list">
        {all.slice(offset, offset + 60).map((t) => (
          <div className="box-row" key={t.id}>
            <span title={t.location}>
              {t.title || t.filename} · {t.artist}{' '}
              <small>
                {Math.round(t.bpm)} {t.key} {t.stemPath ? '♪' : ''}
              </small>
            </span>
            <button onClick={() => run(() => preview(rt, t.id))}>PFL</button>
            {[0, 1].map((d) => (
              <button key={d} onClick={() => run(() => load(rt, d, t.id))}>
                {d ? 'B' : 'A'}
              </button>
            ))}
            <button onClick={() => rt.autodj.add([t.id])}>Queue</button>
            {desktop && key && (
              <button
                onClick={() =>
                  run(async () => {
                    const r = JSON.parse(await desktop({ op: 'identify', id: t.id, key }));
                    if (
                      confirm(
                        'MusicBrainz · ' +
                          Math.round(r.score * 100) +
                          '%\n' +
                          r.artist +
                          ' / ' +
                          r.title +
                          ' / ' +
                          (r.album || '') +
                          '\nUpdate library artist and title?',
                      )
                    ) {
                      await window.dj.libraryUpdateTrack(t.id, {
                        artist: r.artist || t.artist,
                        title: r.title || t.title,
                        album: r.album || t.album,
                      });
                      await refresh();
                    }
                  })
                }
              >
                Identify
              </button>
            )}
          </div>
        ))}
      </div>
    );
  }
  const ids = rows.map((r) => r.id);
  return (
    <>
      <div className="box-row">
        <select
          value={rule.scope || ''}
          onChange={(e) => {
            edit({ ...rule, scope: e.target.value });
            idsFor(null);
            turn(0);
          }}
        >
          <option value="">All music</option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.name}
            </option>
          ))}
        </select>
        <input
          placeholder="Artist, genre, key, slow / mid / fast"
          value={rule.query}
          onChange={(e) => {
            turn(0);
            edit({ ...rule, query: e.target.value });
          }}
        />
        {(['min', 'max', 'rating'] as const).map((k) => (
          <label key={k}>
            {k}{' '}
            <input
              type="number"
              min={0}
              max={k === 'rating' ? 5 : 400}
              value={rule[k]}
              onChange={(e) => {
                turn(0);
                edit({ ...rule, [k]: +e.target.value });
              }}
            />
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={rule.stems}
            onChange={() => edit({ ...rule, stems: !rule.stems })}
          />{' '}
          Stems
        </label>
        <button
          onClick={() => {
            edit(empty);
            turn(0);
          }}
        >
          Clear
        </button>
        <button onClick={silence}>Stop PFL</button>
      </div>
      <div className="box-row">
        <input
          placeholder="Folder / Smart crate"
          value={rule.name}
          onChange={(e) => edit({ ...rule, name: e.target.value })}
        />
        <input
          type="color"
          value={rule.color}
          onChange={(e) => edit({ ...rule, color: e.target.value })}
        />
        <button onClick={() => edit({ ...rule, favorite: !rule.favorite })}>
          {rule.favorite ? '★' : '☆'}
        </button>
        <button
          disabled={!rule.name.trim()}
          onClick={() => store([...rules.filter((r) => r.name !== rule.name), rule])}
        >
          Save rule
        </button>
        <button onClick={() => store(rules.filter((r) => r.name !== rule.name))}>
          Delete rule
        </button>
        <button
          onClick={() => {
            const next = pinned ? null : rule;
            pin(next);
            save('pin', next);
          }}
        >
          {pinned ? 'Unpin' : 'Pin side by side'}
        </button>
        <button
          onClick={() => {
            const next = source ? null : rule;
            restrict(next);
            save('source', next);
            rt.autodj.setSmart(next ? true : rt.autodj.smart);
          }}
        >
          {source
            ? 'Release Auto DJ · ' + (source.name || source.query || 'filtered')
            : 'Limit smart picks to results'}
        </button>
      </div>
      <div className="box-row">
        <label>
          <input
            type="checkbox"
            defaultChecked={saved('repeat', false)}
            onChange={(e) => save('repeat', e.target.checked)}
          />{' '}
          Repeat when exhausted
        </label>
        <label>
          Auto DJ reserve{' '}
          <select
            defaultValue={saved('reserve', 0)}
            onChange={(e) => save('reserve', +e.target.value)}
          >
            <option value="0">None</option>
            {rows.slice(0, 200).map((t) => (
              <option key={t.id} value={t.id}>
                {t.title || t.filename}
              </option>
            ))}
          </select>
        </label>
        <label>
          Smart refill{' '}
          <input
            type="number"
            min="0"
            max="10"
            defaultValue={saved('refill', 0)}
            onChange={(e) => save('refill', Math.min(10, Math.max(0, +e.target.value)))}
          />
        </label>
      </div>
      <RuleTree
        rules={rules}
        choose={(r) => {
          edit(r);
          turn(0);
        }}
      />
      <div className="box-row">
        {rows.length} tracks{' '}
        <button disabled={!page} onClick={() => turn(page - 1)}>
          Previous
        </button>
        <button disabled={(page + 1) * 60 >= rows.length} onClick={() => turn(page + 1)}>
          Next
        </button>
        <button disabled={!ids.length} onClick={() => rt.autodj.add(ids)}>
          Queue results
        </button>
        <button
          onClick={() =>
            run(async () => {
              await window.dj.librarySync();
              await refresh();
            })
          }
        >
          Sync library
        </button>
        {desktop && (
          <>
            <button
              disabled={!ids.length}
              onClick={() =>
                run(() =>
                  desktop({ op: 'export', ids, rate: rt.engine.audioContext?.sampleRate ?? 48000 }),
                )
              }
            >
              Export results to USB
            </button>
            {(['backup', 'restore'] as const).map((op) => (
              <button key={op} onClick={() => run(() => desktop({ op }))}>
                USB {op}
              </button>
            ))}
            <input
              type="password"
              placeholder="AcoustID client key"
              value={key}
              onChange={(e) => enter(e.target.value)}
              title="Identify sends fingerprint and duration to AcoustID"
            />
          </>
        )}
      </div>
      {desktop && (
        <div className="box-row">
          <button onClick={() => run(() => browse('browse'))}>Browse external library</button>
          {live && (
            <>
              {live.name} · {live.tracks.length} tracks · {live.playlists.length} lists
              <button onClick={() => run(() => adopt([]))}>Import all</button>
              <button onClick={() => run(() => browse('detach'))}>Detach</button>
            </>
          )}
        </div>
      )}
      {live && (
        <div style={{ maxHeight: 180, overflow: 'auto' }}>
          {live.tracks
            .map((name, i) => ({ name, i }))
            .filter((t) => t.name.toLowerCase().includes(rule.query.toLowerCase()))
            .slice(0, 120)
            .map((t) => (
              <div key={t.i}>
                <button onClick={() => run(() => adopt([t.i]))}>Import</button> {t.name}
              </div>
            ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 12 }}>
        {list(rows, page * 60)}
        {pinned &&
          list(
            tracks.filter((t) => (!pinned.scope || other?.has(t.id)) && matches(t, pinned)),
            0,
          )}
      </div>
    </>
  );
}
