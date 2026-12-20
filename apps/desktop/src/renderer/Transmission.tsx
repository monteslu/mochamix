import React, { useState, useEffect, useRef } from 'react';
import { deck, DeckKeys as D, MASTER, MasterKeys as M } from '@dj/control-bus';
import { useDj } from './dj-context.js';
import type { Run } from './Collection.js';
export function Transmission({
  run,
  canvas,
  visuals,
  active,
}: {
  run: Run;
  canvas: React.RefObject<HTMLCanvasElement | null>;
  visuals: () => void;
  active: (on: boolean) => void;
}) {
  const rt = useDj(),
    { bus, engine } = rt,
    [host, address] = useState('127.0.0.1'),
    [port, set] = useState(8001),
    [password, pass] = useState(''),
    [url, target] = useState(''),
    [mode, stream] = useState(''),
    [lights, send] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const api = window.dj.booth!;
  useEffect(() => active(!!mode || lights), [mode, lights, active]);
  useEffect(() => {
    if (!lights) return;
    let last = -1,
      source = -1,
      busy = false;
    const timer = setInterval(() => {
      const d = bus.get(MASTER, M.crossfader) > 0 ? 1 : 0,
        g = deck(d + 1),
        bpm = bus.get(g, D.bpm) || bus.get(g, D.fileBpm);
      const pos = Math.floor(
        ((bus.get(g, D.playPosition) * bus.get(g, D.trackSamples) -
          Math.max(0, bus.get(g, D.firstBeatFrame))) *
          bus.get(g, D.fileBpm)) /
          60 /
          (engine.audioContext?.sampleRate || 48000),
      );
      if (!bus.get(g, D.play) || !bpm || pos < 0 || busy || (last === pos && source === d)) return;
      busy = true;
      const change = source !== d || pos !== last + 1;
      last = pos;
      source = d;
      void api({ op: 'os2l', host, port, bpm, pos, change })
        .catch((e) => {
          send(false);
          run(() => {
            throw e;
          });
        })
        .finally(() => (busy = false));
    }, 25);
    return () => {
      clearInterval(timer);
      void api({ op: 'endLights' });
    };
  }, [lights, host, port, rt]);
  async function start(video: boolean) {
    if (mode) return;
    await rt.start();
    if (video) visuals();
    const dest = engine.audioContext!.createMediaStreamDestination(),
      master = engine.getBuses()!.master;
    const media = video ? canvas.current!.captureStream(30) : dest.stream;
    if (video) media.addTrack(dest.stream.getAudioTracks()[0]!);
    const rec = new MediaRecorder(media, { mimeType: video ? 'video/webm' : 'audio/webm' });
    const clean = () => {
      media.getTracks().forEach((t) => t.stop());
      stream('');
      recorder.current = null;
      void api({ op: 'endStream' });
    };
    try {
      stream('Connecting');
      await api(video ? { op: 'stream', url } : { op: 'radio', host, port, password });
      master.connect(dest);
      recorder.current = rec;
      rec.ondataavailable = (e) => {
        if (e.data.size && rec.state === 'recording')
          void e.data
            .arrayBuffer()
            .then((data) => api({ op: 'chunk', data }))
            .catch((err) => {
              if (rec.state === 'recording') rec.stop();
              run(() => {
                throw err;
              });
            });
      };
      rec.onstop = () => {
        master.disconnect(dest);
        clean();
      };
      rec.start(400);
      stream(video ? 'Video' : 'Radio');
    } catch (e) {
      clean();
      throw e;
    }
  }
  return (
    <details>
      <summary>Live output · OS2L, SHOUTcast v1, RTMP</summary>
      <div className="box-row">
        TCP{' '}
        <input disabled={lights || !!mode} value={host} onChange={(e) => address(e.target.value)} />
        <input
          disabled={lights || !!mode}
          type="number"
          value={port}
          onChange={(e) => set(+e.target.value)}
        />
        <button onClick={() => send(!lights)}>
          {lights ? 'Disconnect OS2L' : 'Send OS2L beats'}
        </button>
        <input
          type="password"
          placeholder="Radio source password"
          value={password}
          onChange={(e) => pass(e.target.value)}
        />
        <button disabled={!!mode || lights} onClick={() => run(() => start(false))}>
          Stream MP3
        </button>
        <input
          type="password"
          placeholder="RTMPS URL with key"
          value={url}
          onChange={(e) => target(e.target.value)}
        />
        <button disabled={!!mode} onClick={() => run(() => start(true))}>
          Stream video
        </button>
        {mode && (
          <button disabled={mode === 'Connecting'} onClick={() => recorder.current?.stop()}>
            Stop {mode}
          </button>
        )}
      </div>
      <small>
        Use a trusted network for plaintext SHOUTcast. Enter its source port. FFmpeg receives the
        full video URL in its process arguments. Closing Studio keeps outputs active.
      </small>
    </details>
  );
}
