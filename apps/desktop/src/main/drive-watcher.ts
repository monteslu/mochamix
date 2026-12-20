/**
 * DriveWatcher: notices DJ USB drives (and SD cards) when they are mounted, so a DJ can
 * plug in a rekordbox / Serato / Engine DJ stick and see it in the library sidebar.
 *
 * Polls the OS mount points every few seconds (cheap: a readdir + a few existsSync):
 *   Linux  /media/<user>/*, /run/media/<user>/*, /mnt/*
 *   macOS  /Volumes/* (minus the boot volume)
 *   Windows D: .. Z:
 * and classifies each mounted volume by the vendor folders on it.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { userInfo } from 'node:os';
import type { DjDrive } from '../shared/ipc.js';

/** Which DJ libraries a volume root carries (pure; `exists` injected for tests). */
export function classifyDrive(root: string, exists: (p: string) => boolean): DjDrive['kinds'] {
  const kinds: DjDrive['kinds'] = [];
  if (exists(join(root,'PIONEER','rekordbox','exportLibrary.db'))) kinds.push('onelibrary');
  if (exists(join(root, 'PIONEER', 'rekordbox', 'export.pdb'))) kinds.push('rekordbox');
  if (exists(join(root, '_Serato_'))) kinds.push('serato');
  if (exists(join(root, 'Engine Library'))) kinds.push('engine');
  return kinds;
}

/** Candidate volume roots for this platform. */
export function candidateRoots(platform = process.platform): string[] {
  const list = (dir: string) => {
    try {
      return readdirSync(dir).map((n) => join(dir, n));
    } catch {
      return [];
    }
  };
  if (platform === 'darwin') {
    return list('/Volumes').filter((p) => {
      try {
        // the boot volume is a symlink to / under /Volumes
        return statSync(p).ino !== statSync('/').ino;
      } catch {
        return false;
      }
    });
  }
  if (platform === 'win32') {
    const roots: string[] = [];
    for (let c = 'D'.charCodeAt(0); c <= 'Z'.charCodeAt(0); c++) {
      const r = `${String.fromCharCode(c)}:\\`;
      if (existsSync(r)) roots.push(r);
    }
    return roots;
  }
  let user = '';
  try {
    user = userInfo().username;
  } catch {
    /* ignore */
  }
  return [...list(`/media/${user}`), ...list(`/run/media/${user}`), ...list('/mnt')];
}

export function scanDrives(extraRoots: readonly string[] = []): DjDrive[] {
  const out: DjDrive[] = [];
  for (const root of [...candidateRoots(), ...extraRoots]) {
    const kinds = classifyDrive(root, existsSync);
    if (kinds.length) out.push({ root, name: basename(root) || root, kinds });
  }
  return out;
}

export class DriveWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private last = '';
  drives: DjDrive[] = [];

  constructor(
    private readonly onChange: (drives: DjDrive[]) => void,
    /** Extra roots to always check (tests, or a DJ's own export folder). */
    private readonly extraRoots: () => string[] = () => [],
    private readonly intervalMs = 3000,
  ) {}

  start(): void {
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalMs);
  }

  poll(): void {
    const drives = scanDrives(this.extraRoots());
    const sig = JSON.stringify(drives);
    if (sig === this.last) return;
    this.last = sig;
    this.drives = drives;
    this.onChange(drives);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
