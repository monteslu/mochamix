import { appendFile, lstat, mkdir, readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { LibraryService } from './library-service.js';
import type { GigRequest } from '../shared/ipc.js';
import { z } from 'zod';
import type { LinkRequest, LinkReply } from '../shared/ipc.js';

async function files(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}
// Only accept local sibling files matching the completion stamp from Cheerion.
async function stamp(path: string) {
  const side = path + '.mochamix.json';
  const meta = await lstat(side);
  if (!meta.isFile() || meta.size > 16384) return;
  const m = JSON.parse(await readFile(side, 'utf8'));
  if (
    m.version !== 1 ||
    typeof m.projectId !== 'string' ||
    m.file !== basename(path) ||
    !/(\.stem\.mp4|\.mp3|\.wav)$/i.test(path)
  )
    return;
  const s = await lstat(path);
  if (s.isFile() && s.size > 0 && m.size === s.size && m.mtimeMs === s.mtimeMs)
    return m as { projectId: string; bpm: number; mtimeMs: number };
}
export async function discover(home: string, lib: LibraryService) {
  const dir = join(home, 'exports');
  const folders = [
    dir,
    ...(await files(dir)).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)),
  ];
  let added = 0,
    failed = 0;
  for (const folder of folders)
    for (const e of await files(folder)) {
      if (!e.isFile() || !e.name.endsWith('.mochamix.json')) continue;
      const path = join(folder, e.name.slice(0, -'.mochamix.json'.length));
      try {
        const m = await stamp(path);
        if (!m) continue;
        const key = 'cheerion:' + path,
          signature = String(m.mtimeMs);
        if (lib.db.getSetting(key) === signature) continue;
        if (await lib.addFile(path)) {
          lib.db.setSetting(key, signature);
          added++;
        } else failed++;
      } catch {
        failed++;
      }
    }
  return { added, failed };
}
export async function vote(home: string, lib: LibraryService, a: GigRequest) {
  if (a.op !== 'rate' || (a.rating !== 1 && a.rating !== -1) || a.trackId === a.fromId)
    throw Error('Choose a track or two distinct tracks and a rating');
  const track = async (id?: number, bpm?: number) => {
    const row = id && Number.isInteger(id) ? lib.getTrack(id) : undefined;
    if (!row) throw Error('Load a library track first');
    const m = await stamp(row.location).catch(() => undefined);
    return {
      title: row.title || basename(row.location),
      artist: row.artist,
      projectId: m?.projectId,
      bpm: bpm && bpm >= 40 && bpm <= 300 ? bpm : row.bpm || m?.bpm,
    };
  };
  const event = {
    at: new Date().toISOString(),
    song: await track(a.trackId, a.bpm),
    from: a.fromId != null ? await track(a.fromId) : undefined,
    rating: a.rating,
  };
  await mkdir(home, { recursive: true });
  await appendFile(join(home, 'crowd.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
  return event;
}

// The phone token stays in the main process. The renderer can only send a
// heartbeat or a bounded edit request to the local Cheerion instance.
export async function linkRequest(
  home: string,
  lib: LibraryService,
  request: LinkRequest,
): Promise<LinkReply> {
  const { remoteToken } = JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'));
  if (!/^[\w-]{12,100}$/.test(remoteToken ?? ''))
    throw Error('Start the Cheerion phone page first');
  const port = Number(process.env.CHEERION_REMOTE_PORT ?? 47830);
  const edit = request.op === 'edit';
  const r = await fetch(
    'http://127.0.0.1:' + port + '/r/' + remoteToken + '/api/live' + (edit ? '' : '/poll'),
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(3500),
      body: JSON.stringify(
        edit
          ? {
              op: 'edit',
              projectId: request.projectId,
              bpm: request.bpm,
              bars: request.bars,
              deck: request.deck,
            }
          : request,
      ),
    },
  );
  const data = (await r.json()) as LinkReply & { error?: string };
  if (!r.ok) throw Error(data.error || 'Cheerion unavailable');
  if (data.command?.op === 'deliver') {
    const id = z.string().uuid().parse(data.command.id);
    const path = join(home, 'exports', 'Live', 'Live ' + id + ' (Extended Mix).wav');
    const m = await stamp(path);
    if (!m) throw Error('Waiting for a completed edit');
    const find = () => lib.query({ search: id }).find((t) => t.location === path);
    if (!find() && !(await lib.addFile(path))) throw Error('Could not import gig edit');
    const row = find();
    if (!row) throw Error('Edit missing from library');
    lib.db.setAnalysis(row.id, { bpm: m.bpm, firstBeatFrame: 0 });
    lib.db.setSetting('cheerion:' + path, String(m.mtimeMs));
    data.command.trackId = row.id;
  }
  return data;
}
