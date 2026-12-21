import { DirectorPanel } from './DirectorPanel.js';
import { sing } from './kara-stage.js';
import { useDeckTrack } from './deck-state.js';
import type { Lyrics } from '../shared/lyrics.js';
import { Transmission } from './Transmission.js';
import React, { useEffect, useRef, useState } from 'react';
import {
  deck,
  DeckKeys as D,
  MASTER,
  MasterKeys as M,
  AUTODJ,
  AutoDjKeys as A,
} from '@dj/control-bus';
import { useDj } from './dj-context.js';
import { getDeckTrack } from './deck-state.js';
import { position } from './Prepare.js';
import { saved, save } from './preparation.js';
import type { Run } from './Collection.js';
import type { LibTrack } from '../shared/ipc.js';

export function Show({ run, active }: { run: Run; active: (on: boolean) => void }) {
  const rt = useDj(),
    { bus } = rt,
    desktop = window.dj.booth;
  const [url, show] = useState(''),
    [requests, queue] = useState<string[]>([]),
    [songs, results] = useState<LibTrack[]>([]),
    [request, review] = useState(-1);
  const [singers, rotate] = useState(() => saved<string[]>('singers', [])),
    [singer, set] = useState(''),
    [publish, share] = useState(false),
    [time, at] = useState(''),
    [limit, cap] = useState(() => saved('limit', 0)),
    [history, log] = useState(() => saved<string[]>('history', []));
  const [host, address] = useState('127.0.0.1'),
    [port, change] = useState(9000),
    [osc, send] = useState(false),
    [dmx, lights] = useState('0 0 0'),
    [scenes, store] = useState(() => saved<string[]>('lights', []));
  const canvas = useRef<HTMLCanvasElement>(null),
    videos = useRef<HTMLVideoElement[]>([]),
    rec = useRef<MediaRecorder | null>(null),
    [visuals, start] = useState(false),
    [recording, record] = useState(false),
    [lyrics, caption] = useState(''),
    [archive, auto] = useState(false);
  const [keyshift, pitch] = useState(0),
    [words, flag] = useState(''),
    [songId, bind] = useState<number | null>(null),
    logo = useRef<HTMLImageElement | null>(null);
  const [sending, transmit] = useState(false);
  useEffect(
    () => active(!!url || osc || recording || sending),
    [url, osc, recording, sending, active],
  );
  const dominant = () => {
    const a = bus.get(deck(1), D.play),
      b = bus.get(deck(2), D.play);
    return a !== b ? (a ? 0 : 1) : bus.get(MASTER, M.crossfader) > 0 ? 1 : 0;
  };
  const [follow, followDeck] = useState(false);
  const left = useDeckTrack(0).libraryId,
    right = useDeckTrack(1).libraryId;
  const timed = useRef(new Map<number, Lyrics>());
  useEffect(() => {
    let active = true;
    const update = () => {
      timed.current.clear();
      if (follow)
        for (const id of [left, right])
          if (id)
            void window.dj
              .libraryLyrics(id)
              .then((l) => {
                if (active && l) timed.current.set(id, l);
              })
              .catch(() => {});
    };
    update();
    window.addEventListener('lyrics-updated', update);
    return () => {
      active = false;
      window.removeEventListener('lyrics-updated', update);
    };
  }, [left, right, follow]);
  useEffect(() => {
    if (desktop) void window.dj.settingsGet('archiveMix').then((v) => auto(v === '1'));
  }, []);
  useEffect(() => {
    if (!url || !desktop) return;
    const timer = setInterval(
      () =>
        run(async () => {
          const items: string[] = JSON.parse(await desktop({ op: 'requests' }));
          if (items.length) queue((old) => Array.from(new Set([...old, ...items])).slice(-100));
          if (publish) await desktop({ op: 'broadcast', title: history.slice(0, 8).join(' • ') });
        }),
      2000,
    );
    return () => clearInterval(timer);
  }, [url, publish, history]);
  useEffect(() => {
    let previous = '';
    const timer = setInterval(() => {
      const d = dominant(),
        title = getDeckTrack(d).title;
      if (title && bus.get(deck(d + 1), D.play) && title !== previous) {
        previous = title;
        log((old) => {
          if (old[0] === title) return old;
          const next = [title, ...old].slice(0, 100);
          save('history', next);
          return next;
        });
      }
      if (time && new Date().toTimeString().slice(0, 5) === time) {
        at('');
        run(async () => {
          await rt.start();
          bus.set(AUTODJ, A.enabled, 1);
        });
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [time, rt]);
  useEffect(() => {
    if (!osc || !desktop) return;
    const timer = setInterval(() => {
      const g = deck(dominant() + 1);
      void desktop({
        op: 'osc',
        host,
        port,
        values: [bus.get(g, D.fileBpm), bus.get(g, D.beatDistance), bus.get(MASTER, M.crossfader)],
      }).catch((e) => {
        send(false);
        run(() => {
          throw e;
        });
      });
    }, 100);
    return () => clearInterval(timer);
  }, [osc, host, port]);
  useEffect(() => {
    if (!visuals) return;
    const c = canvas.current!,
      ctx = c.getContext('2d')!;
    const lines = lyrics
      .split('\n')
      .map((line) => {
        const [s, ...words] = line.split(' ');
        return { at: Number(s), text: words.join(' ') };
      })
      .filter((x) => x.text)
      .sort((a, b) => a.at - b.at);
    const timer = setInterval(() => {
      const d = dominant(),
        t = position(rt, d),
        f = (1 + bus.get(MASTER, M.crossfader)) / 2;
      ctx.fillStyle = '#10151f';
      ctx.fillRect(0, 0, 1280, 720);
      for (const i of [0, 1]) {
        const v = videos.current[i],
          g = deck(i + 1);
        if (!v?.src) continue;
        if (bus.get(g, D.play) && v.paused && !v.ended) void v.play().catch(() => {});
        else if (!bus.get(g, D.play) && !v.paused) v.pause();
        if (v.readyState < 2) continue;
        v.playbackRate = Math.min(4, Math.max(0.25, bus.get(g, D.rateRatio) || 1));
        if (Math.abs(v.currentTime - position(rt, i)) > 0.18)
          v.currentTime = Math.min(position(rt, i), v.duration);
        ctx.globalAlpha = i ? f : 1;
        ctx.drawImage(v, 0, 0, 1280, 720);
      }
      ctx.globalAlpha = 1;
      const image = logo.current;
      if (image?.naturalWidth)
        ctx.drawImage(
          image,
          35,
          35,
          160,
          Math.min(120, (160 * image.naturalHeight) / image.naturalWidth),
        );
      ctx.textAlign = 'center';
      ctx.shadowColor = '#000';
      ctx.shadowBlur = 12;
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 52px system-ui';
      const lyricsNow = follow ? timed.current.get(getDeckTrack(d).libraryId ?? -1) : null;
      if (lyricsNow)
        sing(
          ctx,
          lyricsNow,
          rt.engine.audibleFrame(d) / (bus.get(deck(d + 1), D.trackSampleRate) || 48000),
        );
      else
        ctx.fillText(
          (!songId || getDeckTrack(d).libraryId === songId
            ? lines.findLast((x) => x.at <= t)?.text
            : '') ||
            getDeckTrack(d).title ||
            'MochaMix',
          640,
          620,
          1190,
        );
      ctx.font = '32px system-ui';
      ctx.fillStyle = '#66e6c6';
      ctx.fillText(singers[0] || '', 640, 680);
    }, 33);
    return () => {
      clearInterval(timer);
      videos.current.forEach((v) => v.pause());
    };
  }, [visuals, singers, lyrics, rt, songId, follow]);
  async function capture() {
    if (rec.current) {
      rec.current.stop();
      return;
    }
    await rt.start();
    start(true);
    const stream = canvas.current!.captureStream(30),
      dest = rt.engine.audioContext!.createMediaStreamDestination(),
      master = rt.engine.getBuses()!.master;
    master.connect(dest);
    stream.addTrack(dest.stream.getAudioTracks()[0]!);
    const r = new MediaRecorder(stream, { mimeType: 'video/webm' }),
      chunks: Blob[] = [];
    r.ondataavailable = (e) => chunks.push(e.data);
    r.onstop = () => {
      master.disconnect(dest);
      stream.getTracks().forEach((t) => t.stop());
      record(false);
      rec.current = null;
      run(async () => window.dj.saveRecording(await new Blob(chunks).arrayBuffer(), 'webm'));
    };
    r.start(1000);
    rec.current = r;
    record(true);
  }
  async function loadLyrics() {
    const id = getDeckTrack(dominant()).libraryId;
    if (!id) throw Error('Load a library track on the dominant deck');
    const l = await window.dj.libraryLyrics(id);
    bind(id);
    caption(
      l?.lines
        .flatMap((x) =>
          x.words?.length ? x.words.map((w) => w.t + ' ' + w.text) : [x.t + ' ' + x.text],
        )
        .join('\n') || '',
    );
  }
  async function saveLyrics() {
    if (!songId || songId !== getDeckTrack(dominant()).libraryId)
      throw Error('Load words for the current deck first');
    const lines = lyrics
      .trim()
      .split('\n')
      .map((line) => {
        const [s, ...rest] = line.trim().split(/\s+/),
          t = Number(s),
          text = rest.join(' ');
        if (!Number.isFinite(t) || t < 0 || !text)
          throw Error('Each line needs seconds followed by words');
        return { t, text };
      })
      .sort((a, b) => a.t - b.t);
    await window.dj.librarySetLyrics(songId, { source: 'lrc', lines });
    return 'Lyrics saved';
  }
  function singersTo(next: string[]) {
    save('singers', next);
    rotate(next);
  }
  function dismiss(i: number) {
    queue(requests.filter((_, j) => j !== i));
    review(-1);
    results([]);
  }
  return (
    <div className="show-desk">
      <div className="show-controls">
        <h3>Programming</h3>
        <DirectorPanel />
        <div className="box-row">
          Start Auto DJ <input type="time" value={time} onChange={(e) => at(e.target.value)} />
          <label>
            Max track seconds · 0 full{' '}
            <input
              type="number"
              min="0"
              value={limit}
              onChange={(e) => {
                cap(+e.target.value);
                save('limit', +e.target.value);
              }}
            />
          </label>
          <button
            onClick={() => {
              rt.autodj.setSmart(true);
              rt.autodj.setEnergy('ease');
              bus.set(AUTODJ, A.transition, 16);
              save('limit', 0);
              cap(0);
            }}
          >
            Background
          </button>
          <button
            onClick={() => {
              rt.autodj.setSmart(true);
              rt.autodj.setEnergy('build');
              bus.set(AUTODJ, A.transition, 6);
              save('limit', 90);
              cap(90);
            }}
          >
            Short set
          </button>
          {desktop && (
            <label>
              <input
                type="checkbox"
                checked={archive}
                onChange={() => {
                  auto(!archive);
                  run(() => window.dj.settingsSet('archiveMix', archive ? '0' : '1'));
                }}
              />{' '}
              Archive saved audio in library
            </label>
          )}
        </div>
        {desktop && (
          <>
            <div className="box-row">
              <button
                onClick={() =>
                  run(async () => {
                    show(await desktop({ op: url ? 'stop' : 'start' }));
                    share(false);
                  })
                }
              >
                {url ? 'Stop requests' : 'Start LAN requests'}
              </button>
              <code>{url}</code>
              {url && (
                <label>
                  <input
                    type="checkbox"
                    checked={publish}
                    onChange={() => {
                      share(!publish);
                      if (publish) run(() => desktop({ op: 'broadcast', title: '' }));
                    }}
                  />{' '}
                  Share recent tracks
                </label>
              )}
            </div>
            {requests.map((q, i) => (
              <div className="box-row" key={i}>
                {q}
                <button
                  onClick={() =>
                    run(async () => {
                      review(i);
                      results(await window.dj.libraryQuery({ search: q, limit: 5 }));
                    })
                  }
                >
                  Match
                </button>
                <button onClick={() => dismiss(i)}>Dismiss</button>
                {request === i &&
                  songs.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => {
                        if (!rt.autodj.queue.includes(t.id)) rt.autodj.add([t.id]);
                        dismiss(i);
                      }}
                    >
                      Queue {t.title || t.filename}
                    </button>
                  ))}
              </div>
            ))}
            <div className="box-row">
              UDP <input value={host} onChange={(e) => address(e.target.value)} />
              <input type="number" value={port} onChange={(e) => change(+e.target.value)} />
              <button onClick={() => send(!osc)}>{osc ? 'Stop OSC' : 'Start OSC'}</button>
              <label>
                Art-Net 6454 · Universe 0{' '}
                <input value={dmx} onChange={(e) => lights(e.target.value)} />
              </label>
              <button
                onClick={() =>
                  run(() =>
                    desktop({
                      op: 'lights',
                      host,
                      port: 6454,
                      values: dmx.split(/\s+/).map(Number),
                    }),
                  )
                }
              >
                Send DMX
              </button>
              <button
                onClick={() => {
                  const next = [...new Set([...scenes, dmx])];
                  save('lights', next);
                  store(next);
                }}
              >
                Save scene
              </button>
              {scenes.map((s, i) => (
                <button key={s} onClick={() => lights(s)}>
                  Scene {i + 1}
                </button>
              ))}
            </div>
          </>
        )}
        {desktop && (
          <Transmission active={transmit} run={run} canvas={canvas} visuals={() => start(true)} />
        )}
      </div>
      <div className="show-controls">
        <h3>Video and karaoke</h3>
        <label>
          <input
            type="checkbox"
            checked={follow}
            onChange={(e) => {
              followDeck(e.target.checked);
              if (e.target.checked) start(true);
            }}
          />{' '}
          Follow live deck lyrics · Loukai and LRC
        </label>
        <div className="box-row">
          {[0, 1].map((i) => (
            <label key={i}>
              Video {i ? 'B' : 'A'}{' '}
              <input
                type="file"
                accept="video/*"
                onChange={(e) => {
                  const f = e.target.files?.[0],
                    v = videos.current[i]!;
                  if (f) {
                    if (v.src) URL.revokeObjectURL(v.src);
                    v.src = URL.createObjectURL(f);
                    start(true);
                  }
                }}
              />
              <video
                hidden
                muted
                playsInline
                ref={(el) => {
                  if (el) videos.current[i] = el;
                }}
              />
            </label>
          ))}
        </div>
        <div className="box-row">
          <input
            placeholder="Singer · song"
            value={singer}
            onChange={(e) => {
              set(e.target.value);
              pitch(saved('singer/' + e.target.value, 0));
            }}
          />
          <button
            disabled={!singer}
            onClick={() => {
              save('singer/' + singer, keyshift);
              singersTo([...singers, singer]);
              set('');
              pitch(0);
            }}
          >
            Add singer
          </button>
          Key{' '}
          <input
            type="number"
            min="-12"
            max="12"
            value={keyshift}
            onChange={(e) => pitch(Math.min(12, Math.max(-12, +e.target.value)))}
          />
          <button
            disabled={!singers.length}
            onClick={() => bus.set(deck(dominant() + 1), D.pitch, saved('singer/' + singers[0], 0))}
          >
            Apply singer key
          </button>
          <button onClick={() => singersTo(singers.slice(1))}>Next singer</button>
          {singers.join(' → ')}
        </div>
        <div className="box-row">
          <label>
            Logo{' '}
            <input
              type="file"
              accept="image/png,image/jpeg"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const im = new Image();
                im.onload = () => {
                  logo.current = im;
                  URL.revokeObjectURL(im.src);
                };
                im.src = URL.createObjectURL(f);
              }}
            />
          </label>
          <button onClick={() => run(loadLyrics)}>Load words from live deck</button>
          <button onClick={() => run(saveLyrics)}>Save edited timing</button>
          <input
            placeholder="Review words, comma separated"
            value={words}
            onChange={(e) => flag(e.target.value)}
          />
          {words &&
            lyrics
              .split('\n')
              .filter((l) =>
                words
                  .split(',')
                  .some((w) => w.trim() && l.toLowerCase().includes(w.trim().toLowerCase())),
              )
              .map((l, i) => (
                <button
                  key={i}
                  onClick={() =>
                    caption(
                      lyrics
                        .split('\n')
                        .map((x) => (x === l ? x.split(' ')[0] + ' [clean]' : x))
                        .join('\n'),
                    )
                  }
                >
                  {l}
                </button>
              ))}
        </div>
        <div className="box-row">
          <textarea
            placeholder="Seconds then word or line, one per row"
            value={lyrics}
            onChange={(e) => caption(e.target.value)}
          />
          <button disabled={recording} onClick={() => start(!visuals)}>
            {visuals ? 'Stop visuals' : 'Start visuals'}
          </button>
          <button onClick={() => run(() => canvas.current!.requestFullscreen())}>Fullscreen</button>
          <button onClick={() => run(capture)}>
            {recording ? 'Save video' : 'Record video + master'}
          </button>
        </div>
      </div>
      <aside>
        <h3>Program monitor</h3>
        <div className="show-monitor">
          <canvas width="1280" height="720" ref={canvas} />
          {!visuals && <button onClick={() => start(true)}>Enable monitor</button>}
        </div>
        <h3>Recent tracks</h3>
        {history.length ? (
          <ol>
            {history.slice(0, 10).map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ol>
        ) : (
          <small>Play a deck to start the history.</small>
        )}
      </aside>
    </div>
  );
}
