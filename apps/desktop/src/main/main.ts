import {issues} from '../shared/library-files.js'
import type {InteropLibrary} from '@dj/interop'
import {endLights,endStream} from './live-output.js'
import {booth,closeBooth} from './booth.js';
const boothWindows=new Set<number>();
import {readSqliteLibrary} from './sqlite-library.js';
/**
 * Electron main process — the CoreServices-equivalent (03-architecture.md §3).
 *
 * M1 scope is deliberately thin: serve the renderer from a custom `app://`
 * protocol with COOP/COEP headers baked in (so the renderer is cross-origin
 * isolated and SharedArrayBuffer + WASM threads work — 10-electron-feasibility.md
 * §5), create the window, and provide a file-open dialog. The control bus lives in
 * the RENDERER for M1; making it main-authoritative with an IPC mirror is a later
 * milestone.
 *
 * Why a custom protocol instead of loadFile(): COOP/COEP injected via
 * onHeadersReceived do NOT reliably reach the top-level file:// document, so
 * `crossOriginIsolated` stays false and SharedArrayBuffer is undefined. Serving
 * from a registered streaming protocol lets us set the headers on the document
 * response itself, which is the bulletproof approach for packaged apps.
 */

import { app, BrowserWindow, ipcMain, dialog, protocol, net } from 'electron';
import { manageMcp } from './mcp-settings.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile, writeFile, mkdir, access, readdir, rm } from 'node:fs/promises';
import { existsSync, cpSync, renameSync, writeFileSync, statSync, createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { dirname, join, normalize, basename, extname } from 'node:path';
import { LibraryService } from './library-service.js';
import { planSet, type QueryOptions } from '@dj/db';
import type { StoredCue, TrackMetadataPatch, LinkState } from '../shared/ipc.js';
import type { Lyrics } from '../shared/lyrics.js';
import { DriveWatcher } from './drive-watcher.js';
import { Broadcaster, type BroadcastConfig } from './broadcast.js';
import { LinkPeer } from './link.js';
import {
  readDriveLibrary,
  importInterop,
  parseLibraryFile,
  exportInterop,
  writeLibraryFile,
  type ExportFormat,
} from './drive-library.js';
import { isWebGpuPath, resolveWebGpuPath, ensureModel } from '@dj/stems/asset-server';

const __dirname = dirname(fileURLToPath(import.meta.url));
// main.js (esbuild-bundled) lives at dist-main/main.js → renderer is one up.
const RENDERER_DIR = join(__dirname, '../dist-renderer');
// Bundled Mixxx controller mappings (their actual GPL res/controllers tree). In dev the
// source lives at apps/desktop/resources/controllers; packaged, electron-builder copies
// it under resources/. Resolve to whichever exists.
const CONTROLLERS_DIR = join(__dirname, '../resources/controllers');
const isDev = process.argv.includes('--dev');

// Log versions on startup so a pasted console dump unambiguously shows WHICH
// Electron/Chromium actually ran (stale binaries vs the upgraded one are otherwise
// indistinguishable in the logs).
console.log(
  `[MochaMix] electron ${process.versions.electron} | chromium ${process.versions.chrome} | node ${process.versions.node}`,
);

// Set a clean app name BEFORE any getPath('userData') call. The package name is
// "@dj/desktop", whose "/" produces a nested userData path
// (.config/@dj/desktop) — fragile for file creation. Use a flat name.
app.setName('MochaMix');

// One-time migration of the pre-rename data dir. The app used to be "dj-app", so its
// userData lived at <appData>/dj-app. After the MochaMix rename Electron points at
// <appData>/MochaMix; without migrating, the existing library + settings would look wiped.
// If the legacy dir exists and the new one hasn't been populated with a real library yet,
// move the legacy data into the MochaMix dir ONCE, then use the properly-named dir forever.
migrateLegacyUserData();

function migrateLegacyUserData(): void {
  const appData = app.getPath('appData');
  const legacy = join(appData, 'dj-app');
  const current = join(appData, 'MochaMix'); // = userData under the new name
  const marker = join(current, '.migrated-from-dj-app');

  // Already migrated, or nothing to migrate.
  if (existsSync(marker) || !existsSync(legacy)) return;

  // Which dir holds the real library? The library lives in library.db. The MochaMix dir
  // was auto-created on first launch after the rename (so its db is just a fresh schema),
  // while the legacy dir has the user's actual tracks. The legacy db being LARGER is the
  // honest signal that it's the one to keep. (Also migrate localStorage = theme/settings.)
  const newDb = join(current, 'library.db');
  const legacyDb = join(legacy, 'library.db');
  const hasLegacyLibrary = existsSync(legacyDb);
  const legacyIsRicher = hasLegacyLibrary && safeSize(legacyDb) >= safeSize(newDb);

  try {
    if (!hasLegacyLibrary || !legacyIsRicher) {
      // Legacy has no db, or the new dir already holds an equal/larger library → keep new.
      writeFileSync(marker, new Date().toISOString());
      return;
    }
    // MochaMix is the auto-created throwaway. Replace it with the legacy data:
    // 1) move the throwaway aside, 2) copy legacy → MochaMix, 3) drop the marker.
    if (existsSync(current)) {
      const stash = `${current}.pre-migrate-${Date.now()}`;
      renameSync(current, stash);
    }
    cpSync(legacy, current, { recursive: true });
    writeFileSync(marker, new Date().toISOString());
    console.log(`[MochaMix] migrated userData from ${legacy} → ${current}`);
  } catch (e) {
    // Migration failed — fall back to the legacy dir so the library is never lost.
    console.error('[MochaMix] userData migration failed, using legacy dir:', e);
    app.setPath('userData', legacy);
  }
}

function safeSize(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

// WebGPU enablement — EXACTLY what loukai does (it runs WebGPU fine on this box).
// MUST be set here (module load, before app ready) — switches applied inside
// whenReady() are read too late.
//   enable-unsafe-webgpu : makes navigator.gpu appear in Electron on Linux
//   enable-features=Vulkan : provides the actual Dawn backend (without it WebGPU is
//        absent or "super slow"). Linux→Vulkan, macOS→Metal, Windows→D3D12.
// On Linux the Vulkan backend is incompatible with the Wayland ozone backend
// (vkAcquireNextImageKHR hangs / GPU process crash), so WebGPU needs X11 ozone —
// forced both here AND via ELECTRON_OZONE_PLATFORM_HINT in run-electron.mjs (the
// commandLine switch alone is read too late on a Wayland session).
// Headless runs (the Electron e2e suite: --ozone-platform=headless) have no display to
// present to, and the Vulkan feature segfaults the GPU process there; skip it so the
// e2e harness can drive the real app. Normal launches are unaffected.
const HEADLESS = process.argv.includes('--ozone-platform=headless');
if (!HEADLESS) {
  app.commandLine.appendSwitch('enable-unsafe-webgpu');
  app.commandLine.appendSwitch('enable-features', 'Vulkan');
}
// NOTE: do NOT force ozone-platform=x11 here. On a Wayland session that forces the
// window to present via XWayland and FAILS ("GetGeometry failed for window 1" → no
// window). Keep the window on the auto-picked (Wayland) ozone; WebGPU/Vulkan COMPUTE
// works regardless (the adapter is available on Wayland too — verified on this box).

// Frame pacing. By DEFAULT we leave Chromium's normal vsync in place: rAF fires once
// per display refresh (60/120Hz), which is smooth, tear-free, and renders exactly the
// frames that get shown — no waste. (Our render loop is a single shared rAF; audio is
// on the AudioWorklet's real-time thread, independent of frame rate.)
//
// DJ_UNCAP=1 disables the frame-rate limit + GPU vsync. This is ONLY needed as a
// workaround for a specific Wayland/4K Linux setup where Chromium otherwise pegs rAF
// at 30fps. It causes tearing + renders thousands of discarded fps (wasted power), so
// it is opt-in, not the default.
if (process.env.DJ_UNCAP === '1') {
  app.commandLine.appendSwitch('disable-frame-rate-limit');
  app.commandLine.appendSwitch('disable-gpu-vsync');
}

// This is OUR app, not an untrusted web page, so the browser autoplay-gesture
// requirement (which forces a "start audio" click before AudioContext can run) does
// NOT apply. Disable it so the engine auto-starts on load — no start-audio button.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');


const SCHEME = 'app';
const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

// Register the custom scheme as privileged BEFORE app ready: secure context,
// supports fetch, streaming, and is treated like https for isolation purposes.
protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

/** Map an app:// request to a file under the renderer dir and stream it back. */
/** Minimal extension → MIME map for the renderer's own assets (served from disk). */
function mimeForPath(p: string): string {
  const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
  const map: Record<string, string> = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    json: 'application/json; charset=utf-8',
    wasm: 'application/wasm',
    map: 'application/json; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    woff2: 'font/woff2',
    woff: 'font/woff',
    ttf: 'font/ttf',
  };
  return map[ext] ?? 'application/octet-stream';
}

const VIDEO_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska' };

async function serveMedia(id: number, request: Request): Promise<Response> {
  const path = getLibrary().getTrack(id)?.location;
  const type = path ? VIDEO_TYPES[extname(path).toLowerCase()] : undefined;
  // stem files are .stem.mp4 audio containers, not videos
  if (!path || !type || path.toLowerCase().endsWith('.stem.mp4')) return new Response('no video', { status: 404 });
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return new Response('missing', { status: 404 });
  }
  const m = /bytes=(\d*)-(\d*)/.exec(request.headers.get('range') ?? '');
  const start = m && m[1] ? Number(m[1]) : 0;
  const end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  if (start >= size || end < start) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  const body = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream;
  const headers = new Headers(ISOLATION_HEADERS);
  headers.set('Content-Type', type);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Length', String(end - start + 1));
  if (m) headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  return new Response(body, { status: m ? 206 : 200, headers });
}

function handleAppProtocol(request: Request): Promise<Response> {
  const url = new URL(request.url);
  // app://app/index.html → RENDERER_DIR/index.html
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/' || pathname === '') {
    pathname = '/index.html';
  }
  // WebGPU stem-generation libs + ONNX models: download-once-cache, served
  // same-origin (so the renderer's dynamic import()s + fetch()s resolve under COEP).
  if (isWebGpuPath(pathname)) {
    return resolveWebGpuPath(pathname)
      .then((hit) => {
        if (!hit) return new Response('unknown asset', { status: 404 });
        return net.fetch(pathToFileURL(hit.file).toString()).then((res) => {
          const headers = new Headers(res.headers);
          for (const [k, v] of Object.entries(ISOLATION_HEADERS)) headers.set(k, v);
          headers.set('Content-Type', hit.mime);
          headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
          headers.set('Cache-Control', 'public, max-age=31536000, immutable');
          return new Response(res.body, { status: res.status, headers });
        });
      })
      .catch((e) => new Response(`asset error: ${String(e)}`, { status: 502 }));
  }
  // A library track's music video, for display windows (only library tracks, by id: no
  // arbitrary paths). Byte ranges, because <video> seeks with them.
  const media = /^\/media\/(\d+)$/.exec(pathname);
  if (media) return serveMedia(Number(media[1]), request);
  // Prevent path traversal.
  const filePath = normalize(join(RENDERER_DIR, pathname));
  if (!filePath.startsWith(normalize(RENDERER_DIR))) {
    return Promise.resolve(new Response('forbidden', { status: 403 }));
  }
  // Read bytes directly off disk instead of net.fetch(file://). net.fetch routes through
  // Electron's network stack, which added ~seconds of latency to loading the renderer
  // bundle on startup; a direct readFile is far faster and we set the headers ourselves.
  return readFile(filePath)
    .then((buf) => {
      const headers = new Headers(ISOLATION_HEADERS);
      headers.set('Content-Type', mimeForPath(pathname));
      // Vite emits content-hashed, immutable files under /assets/ (index-<hash>.js). Cache
      // those hard so relaunch serves them from cache. The HTML entry keeps a constant
      // name (points at fresh hashes), so it must NOT cache or a rebuild loads stale code.
      const immutable = pathname.startsWith('/assets/') && /-[A-Za-z0-9_-]{8,}\.\w+$/.test(pathname);
      headers.set(
        'Cache-Control',
        immutable ? 'public, max-age=31536000, immutable' : 'no-store, must-revalidate',
      );
      return new Response(new Uint8Array(buf), { status: 200, headers });
    })
    .catch(() => new Response('not found', { status: 404 }));
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0f0c08',
    title: 'MochaMix',
    // Headless (e2e): no display surface exists, so render offscreen (a normal window
    // segfaults under --ozone-platform=headless).
    // window/taskbar icon (Linux/Windows; macOS uses the bundle icon)
    icon: join(__dirname, '../resources/icon.png'),
    show: !HEADLESS,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: HEADLESS,
      // A DJ app is driven by a hardware controller, not the screen — it must keep
      // rendering at full rate even when the window loses focus (you're looking at the
      // decks, touching the controller). Electron throttles rAF on unfocused/occluded
      // windows by default → the 30fps / laggy fader animation. Turn it off.
      backgroundThrottling: false,
    },
  });

  // Grant Web MIDI. Without these handlers Electron silently hands the renderer an
  // EMPTY device list (navigator.requestMIDIAccess resolves but enumerates nothing),
  // which looks like "no controller" even when one is plugged in. We approve midi +
  // midiSysex (DJ controllers need sysex for LED/display init). setPermissionCheckHandler
  // is the SYNCHRONOUS check requestMIDIAccess uses; the request handler covers the
  // async prompt path. (Our own app, local content — safe to grant.)
  const ses = win.webContents.session;
  // Our own local app content → grant the permissions it needs (notably midi/midiSysex).
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(true));
  ses.setPermissionCheckHandler(() => true);
  // WebHID (HID controller mappings): Electron has no device chooser UI, so pick the
  // device the mapping asked for (requestDevice filters) and allow HID access.
  ses.on('select-hid-device', (event, details, callback) => {
    event.preventDefault();
    callback(details.deviceList[0]?.deviceId ?? '');
  });
  ses.setDevicePermissionHandler((details) => details.deviceType === 'hid');

  win.webContents.on('console-message', (_e, _level, message) => {
    console.log(`[renderer] ${message}`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error(`[renderer] process gone: ${details.reason}`);
  });

  const load = () => {
    if (isDev && process.env.VITE_DEV_SERVER_URL) {
      void win.loadURL(process.env.VITE_DEV_SERVER_URL);
      win.webContents.openDevTools();
    } else {
      void win.loadURL(`${SCHEME}://app/index.html`);
      if (isDev) win.webContents.openDevTools();
    }
  };

  // In dev, purge any cached renderer first so a rebuild ALWAYS shows — the #1
  // "my changes aren't showing" cause. Cheap; only runs with --dev.
  if (isDev) {
    void win.webContents.session.clearCache().finally(load);
  } else {
    load();
  }

  const id=win.webContents.id;boothWindows.add(id);win.on("closed",()=>{boothWindows.delete(id);closeBooth();endLights();endStream()})
  return win;
}

// IPC: open a file dialog and return the picked file's bytes + name.
ipcMain.handle('dialog:openTrack', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Load track',
    properties: ['openFile'],
    filters: [
      {
        name: 'Audio',
        extensions: ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'aiff', 'aif'],
      },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  const path = result.filePaths[0]!;
  const buf = await readFile(path);
  const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { name: path.split(/[\\/]/).pop() ?? 'track', data: arrayBuffer, path };
});

// IPC: read a dropped file path's bytes.
ipcMain.handle('track:read', async (_e, path: string) => {
  const buf = await readFile(path);
  const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return { name: path.split(/[\\/]/).pop() ?? 'track', data: arrayBuffer };
});

// --- Library service + IPC -------------------------------------------------

let library: LibraryService | null = null;
function getLibrary(): LibraryService {
  if (library) {
    return library;
  }
  const dbPath = join(app.getPath('userData'), 'library.db');
  try {
    library = new LibraryService(dbPath);
    // Self-heal: drop stem links whose .stem.mp4 was deleted off disk while the app
    // was closed, so a row never shows "stems" for a file that's gone.
    void library.pruneMissingStems().then((n) => {
      if (n > 0) console.log(`[library] pruned ${n} missing stem file(s)`);
    });
  } catch (err) {
    // The on-disk DB couldn't be opened (corruption / stale lock the cleanup
    // missed / permissions). Rather than fail every IPC call, fall back to an
    // in-memory library so the app stays usable; the user just won't have a
    // persisted library this session. Surface it once.
    console.error(`Library DB at ${dbPath} failed to open; using in-memory fallback:`, err);
    library = new LibraryService(':memory:');
  }
  return library;
}

ipcMain.handle('library:query', (_e, opts: QueryOptions) => getLibrary().query(opts));
ipcMain.handle('library:count', (_e, search?: string) => getLibrary().count(search));

// ── Stem model: download (with progress) before generation ───────────────────
// The ~126MB htdemucs model downloads once on first use. Called before generating so the
// renderer can show a "downloading model" indicator; streams byte progress back to the
// caller via 'stems:modelProgress'. Resolves immediately if already cached.
ipcMain.handle('stems:ensureModel', async (e) => {
  await ensureModel((received, total) => {
    if (!e.sender.isDestroyed()) {
      e.sender.send('stems:modelProgress', { received, total });
    }
  });
});

// ── Visual display windows (the output-bus consumer side) ────────────────────
// dj-app emits data; a popup display window renders the visuals. The main process
// relays frames from the producer (main renderer) to every open display window.
const displayWindows = new Set<BrowserWindow>();
ipcMain.handle('display:open', () => {
  const disp = new BrowserWindow({
    width: 1280,
    height: 720,
    backgroundColor: '#000000',
    title: 'MochaMix visualizer',
    autoHideMenuBar: true,
    // headless (e2e): no display surface, render offscreen like the main window
    show: !HEADLESS,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // visuals must keep rendering when unfocused
      offscreen: HEADLESS,
    },
  });
  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    void disp.loadURL(new URL('display.html', process.env.VITE_DEV_SERVER_URL).href);
  } else {
    void disp.loadURL(`${SCHEME}://app/display.html`);
  }
  displayWindows.add(disp);
  disp.on('closed', () => displayWindows.delete(disp));
  // control directives are one-off events: a display that was still loading (or opened
  // later) would miss the conductor's choice, so replay the recent ones once it is up
  disp.webContents.on('did-finish-load', () => {
    for (const f of lastControls) disp.webContents.send('display:frame', f);
  });
  return true;
});
// Producer (main renderer) → relay each frame to all display windows. Audio frames are
// high-rate; this is a thin forward (no processing). The transferable Uint8Array is
// structured-cloned over IPC.
const lastControls: unknown[] = [];
ipcMain.on('display:frame', (_e, frame: unknown) => {
  if ((frame as { kind?: string }).kind === 'control') {
    lastControls.push(frame);
    if (lastControls.length > 16) lastControls.shift();
  }
  for (const w of displayWindows) {
    if (!w.isDestroyed()) w.webContents.send('display:frame', frame);
  }
});
// ── Controller mappings (bundled Mixxx res/controllers) ──────────────────────
// list = the picker index (name/author/file); readFile = a single mapping file's text
// (xml or js), used to load a mapping + its referenced <file> scripts.
ipcMain.handle('controllers:list', async () => {
  try {
    const idx = await readFile(join(CONTROLLERS_DIR, 'index.json'), 'utf8');
    return JSON.parse(idx) as Array<{ file: string; name: string; author: string }>;
  } catch {
    return [];
  }
});
ipcMain.handle('controllers:readFile', async (_e, filename: string) => {
  // Guard against path traversal — only files directly inside the controllers dir.
  const safe = basename(filename);
  if (safe !== filename) return null;
  try {
    return await readFile(join(CONTROLLERS_DIR, safe), 'utf8');
  } catch {
    // Fall back to USER controllers (clones/edits live in userData) so user mappings
    // and their <file> scripts also resolve through the same read path.
    try {
      return await readFile(join(userControllersDir(), safe), 'utf8');
    } catch {
      return null;
    }
  }
});

// ── USER controller mappings (cloned/edited copies, in userData/controllers) ──
function userControllersDir(): string {
  return join(app.getPath('userData'), 'controllers');
}
ipcMain.handle('userControllers:list', async () => {
  try {
    const dir = userControllersDir();
    const files = (await readdir(dir)).filter((f) => f.endsWith('.midi.xml'));
    const out: Array<{ file: string; name: string }> = [];
    for (const file of files) {
      const xml = await readFile(join(dir, file), 'utf8');
      const name = (/<name>([^<]+)<\/name>/i.exec(xml)?.[1] ?? file.replace(/\.midi\.xml$/, '')).trim();
      out.push({ file, name });
    }
    return out;
  } catch {
    return [];
  }
});
ipcMain.handle('userControllers:read', async (_e, filename: string) => {
  const safe = basename(filename);
  if (safe !== filename) return null;
  try {
    return await readFile(join(userControllersDir(), safe), 'utf8');
  } catch {
    return null;
  }
});
ipcMain.handle('userControllers:save', async (_e, filename: string, content: string) => {
  const safe = basename(filename);
  if (safe !== filename || (!safe.endsWith('.midi.xml') && !safe.endsWith('.js'))) return false;
  const dir = userControllersDir();
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, safe), content, 'utf8');
  return true;
});
ipcMain.handle('userControllers:delete', async (_e, filename: string) => {
  const safe = basename(filename);
  if (safe !== filename) return false;
  try {
    await rm(join(userControllersDir(), safe), { force: true });
    return true;
  } catch {
    return false;
  }
});

// Persist the user's chosen controller mapping + device so it auto-loads next launch
// (instead of falling back to Generic auto-connect). Stored as a small JSON in userData.
function controllerConfigPath(): string {
  return join(app.getPath('userData'), 'controller-config.json');
}
ipcMain.handle('controllerConfig:get', async () => {
  try {
    return JSON.parse(await readFile(controllerConfigPath(), 'utf8')) as {
      mapping: string;
      device: string | null;
    };
  } catch {
    return null; // nothing saved yet (or unreadable) → caller falls back to auto-connect
  }
});
ipcMain.handle(
  'controllerConfig:set',
  async (_e, config: { mapping: string; device: string | null } | null) => {
    try {
      if (config === null) {
        await rm(controllerConfigPath(), { force: true });
      } else {
        await writeFile(controllerConfigPath(), JSON.stringify(config), 'utf8');
      }
      return true;
    } catch {
      return false;
    }
  },
);

ipcMain.handle('library:crates', () => getLibrary().listCrates());
ipcMain.handle('library:crateTracks', (_e, id: number) => getLibrary().crateTracks(id));

// ── Playlists ────────────────────────────────────────────────────────────────
ipcMain.handle('library:playlists', () => getLibrary().db.listPlaylists());
ipcMain.handle('library:playlistTracks', (_e, id: number) => getLibrary().db.playlistTracks(id));
ipcMain.handle('library:createPlaylist', (_e, name: string) => getLibrary().db.createPlaylist(name));
ipcMain.handle('library:addToPlaylist', (_e, plId: number, trackId: number) =>
  getLibrary().db.addToPlaylist(plId, trackId),
);
ipcMain.handle('library:removeFromPlaylist', (_e, plId: number, trackId: number) =>
  getLibrary().db.removeFromPlaylist(plId, trackId),
);
ipcMain.handle('library:renamePlaylist', (_e, plId: number, name: string) =>
  getLibrary().db.renamePlaylist(plId, name),
);
ipcMain.handle('library:deletePlaylist', (_e, plId: number) => getLibrary().db.deletePlaylist(plId));
// ── Crates ───────────────────────────────────────────────────────────────────
ipcMain.handle('library:createCrate', (_e, name: string) => getLibrary().db.createCrate(name));
ipcMain.handle('library:addToCrate', (_e, c: number, t: number) => getLibrary().db.addToCrate(c, t));
ipcMain.handle('library:removeFromCrate', (_e, c: number, t: number) => getLibrary().db.removeFromCrate(c, t));
ipcMain.handle('library:renameCrate', (_e, c: number, name: string) => getLibrary().db.renameCrate(c, name));
ipcMain.handle('library:deleteCrate', (_e, c: number) => getLibrary().db.deleteCrate(c));
ipcMain.handle('library:cratesForTrack', (_e, t: number) => getLibrary().db.cratesForTrack(t));
// ── History: one session playlist per launch, created on the first logged play ──
let historySession: number | null = null;
function logHistory(trackId: number): void {
  const db = getLibrary().db;
  if (historySession == null) {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    historySession = db.startHistorySession(
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    );
  }
  db.logHistory(historySession, trackId);
}
ipcMain.handle('library:history', () => getLibrary().db.listHistory());
// ── Ableton Link ──
let link: LinkPeer | null = null;
const linkState = (): LinkState => ({
  enabled: !!link,
  peers: link?.numPeers() ?? 0,
  bpm: link?.bpm ?? 120,
  intercept: Number(link?.intercept ?? 0n),
  microsPerBeat: Number(link?.timeline.microsPerBeat ?? 500000n),
  beatOrigin: Number(link?.timeline.beatOrigin ?? 0n) / 1e6,
  timeOrigin: Number(link?.timeline.timeOrigin ?? 0n),
  isPlaying: link?.startStop.isPlaying ?? false,
});
const pushLink = () => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('link:state', linkState());
};
ipcMain.handle('link:enable', async (_e, on: boolean, bpm?: number) => {
  if (on && !link) {
    // MOCHAMIX_LINK_PORT: tests use a private port so they never join a real session
    const port = Number(process.env.MOCHAMIX_LINK_PORT) || undefined;
    link = new LinkPeer(bpm && bpm > 0 ? bpm : 120, { port });
    link.onChange(pushLink);
    await link.start();
  } else if (!on && link) {
    link.stop();
    link = null;
  }
  return linkState();
});
ipcMain.handle('link:setTempo', (_e, bpm: number) => link?.setTempo(bpm));
ipcMain.handle('link:state', () => linkState());
app.on('before-quit', () => link?.stop());

// ── Live broadcasting (Icecast PUT source) ──
const broadcaster = new Broadcaster((status, detail) => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('broadcast:status', { status, detail });
});
ipcMain.handle('broadcast:start', (_e, cfg: BroadcastConfig) => broadcaster.start(cfg));
ipcMain.handle('broadcast:stop', () => broadcaster.stop());
ipcMain.on('broadcast:chunk', (_e, chunk: ArrayBuffer) => broadcaster.write(Buffer.from(chunk)));
// ── DJ drives (USB sticks / SD cards with rekordbox, Serato, Engine libraries) ──
const driveWatcher = new DriveWatcher((drives) => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('drives:changed', drives);
}, () => (process.env.MOCHAMIX_EXTRA_DRIVE ? [process.env.MOCHAMIX_EXTRA_DRIVE] : []));
ipcMain.handle('drives:list', () => {
  driveWatcher.poll();
  return driveWatcher.drives;
});
// Tag write-back: only ever writes the library's own file for that track id, via a
// sibling temp file + rename so a crash mid-write can't leave a half-written song.
ipcMain.handle('library:writeTrackFile', async (_e, id: number, bytes: ArrayBuffer) => {
  const track = getLibrary().db.getTrack(id);
  if (!track) return false;
  const tmp = `${track.location}.mochamix-tmp`;
  await writeFile(tmp, Buffer.from(bytes));
  renameSync(tmp, track.location);
  return true;
});
ipcMain.handle('library:missing', () => getLibrary().db.listMissing());
ipcMain.handle('library:planSet', (_e, src: { crateId?: number; playlistId?: number }, name: string) => {
  const db = getLibrary().db;
  const pool = src.crateId != null ? db.crateTracks(src.crateId) : db.playlistTracks(src.playlistId ?? -1);
  const set = planSet(pool, (id) => db.playedAfter(id));
  const playlistId = db.createPlaylist(name);
  for (const t of set) db.addToPlaylist(playlistId, t.id);
  return { playlistId, count: set.length };
});
ipcMain.handle('library:suggest', (_e, id: number, limit?: number) => getLibrary().db.suggestNext(id, limit ?? 30));
ipcMain.handle('library:duplicates', () => getLibrary().db.findDuplicates());
ipcMain.handle('library:relinkFolder', async () => {
  const r = await dialog.showOpenDialog({ title: 'Find moved tracks in…', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const db = getLibrary().db;
  const missing = db.listMissing();
  const want = new Map<string, number[]>();
  for (const m of missing) {
    const k = m.filename.toLowerCase();
    if (!want.has(k)) want.set(k, []);
    want.get(k)!.push(m.id);
  }
  let relinked = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12 || !want.size) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else {
        const ids = want.get(e.name.toLowerCase());
        const id = ids?.shift();
        if (id != null && db.relocateTrack(id, p)) relinked++;
        if (ids && !ids.length) want.delete(e.name.toLowerCase());
      }
    }
  };
  await walk(r.filePaths[0], 0);
  return { relinked, stillMissing: missing.length - relinked };
});
async function reviewTransfer(lib:InteropLibrary,rate:number){
 const db=getLibrary().db,byPath=new Map(db.queryTracks().map(t=>[t.location,t.id]))
 const notes=issues(lib,rate,path=>{const id=byPath.get(path);return id?{cues:db.getCues(id).length>0,grid:!!db.getSetting('grid:'+id)}:undefined})
 if(!notes.length)return true
 const result=await dialog.showMessageBox({type:'question',message:'Review '+notes.length+' transfer notes before importing',detail:notes.slice(0,14).join('\n')+(notes.length>14?'\n… and '+(notes.length-14)+' more':''),buttons:['Cancel','Import'],cancelId:0,defaultId:0})
 return result.response===1
}
ipcMain.handle('library:importFile', async (_e, sampleRate: number) => {
  const r = await dialog.showOpenDialog({
    title: 'Import a DJ library or playlist',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'DJ libraries & playlists', extensions: ['xml', 'nml', 'm3u', 'm3u8', 'csv', 'crate', 'json', 'db', 'sqlite', 'sqlite3'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const total = { tracks: 0, cues: 0, playlists: 0 };
  for (const p of r.filePaths) {
    const lib = /\.(db|sqlite3?)$/i.test(p) ? await readSqliteLibrary(p) : parseLibraryFile(basename(p), new Uint8Array(await readFile(p)), dirname(p));
    if(!await reviewTransfer(lib,sampleRate||48000))continue
    const s = importInterop(getLibrary().db, lib, sampleRate || 48000);
    total.tracks += s.tracks;
    total.cues += s.cues;
    total.playlists += s.playlists;
  }
  return total;
});
ipcMain.handle(
  'library:exportFile',
  async (_e, format: ExportFormat, sampleRate: number, scope?: { playlistId?: number; crateId?: number }) => {
    const ext = { 'rekordbox-xml': 'xml', 'traktor-nml': 'nml', m3u: 'm3u8', csv: 'csv', 'mochamix-json': 'mochamix.json' }[format];
    const r = await dialog.showSaveDialog({
      title: 'Export library',
      defaultPath: join(app.getPath('documents'), `mochamix-${format}.${ext}`),
      filters: [{ name: format, extensions: [ext] }],
    });
    if (r.canceled || !r.filePath) return null;
    const lib = exportInterop(getLibrary().db, sampleRate || 48000, scope ?? {});
    await writeFile(r.filePath, writeLibraryFile(lib, format), 'utf8');
    return r.filePath;
  },
);
ipcMain.handle('drives:import', async (_e, root: string, sampleRate: number) => {
  const drive = driveWatcher.drives.find((d) => d.root === root);
  if (!drive) throw new Error(`no DJ drive mounted at ${root}`);
  const lib = await readDriveLibrary(drive);
  if (!(await reviewTransfer(lib, sampleRate || 48000))) return null;
  return importInterop(getLibrary().db, lib, sampleRate || 48000, drive.name);
});
ipcMain.handle('library:updateTrack', (_e, id: number, patch: TrackMetadataPatch) =>
  getLibrary().db.updateTrackMetadata(id, patch),
);
ipcMain.handle(
  'library:setAnalysis',
  (
    _e,
    id: number,
    a: {
      bpm?: number;
      firstBeatFrame?: number;
      key?: string;
      waveform?: Uint8Array;
      analyzedAt?: number;
      bpmLocked?: number;
    },
  ) => getLibrary().setAnalysis(id, a),
);
ipcMain.handle('library:waveform', (_e, id: number) => getLibrary().getWaveform(id));
ipcMain.handle('library:downbeats', (_e, id: number) => getLibrary().getDownbeats(id));
ipcMain.handle('library:prepare', (_e, id: number, rate: number, request: import('../shared/preparation.js').Request) =>
  getLibrary().preparation.run(id, rate, request));
ipcMain.handle('library:lyrics', (_e, id: number) => getLibrary().lyrics(id));
ipcMain.handle('library:setLyrics', (_e, id: number, l: Lyrics | null) => getLibrary().setLyrics(id, l));
ipcMain.handle('library:getCues', (_e, id: number) => getLibrary().getCues(id));
ipcMain.handle('library:setCues', (_e, id: number, cues: StoredCue[]) => getLibrary().setCues(id, cues));
ipcMain.handle('library:stemWaveforms', (_e, id: number) => getLibrary().db.getStemWaveforms(id));
ipcMain.handle('library:setStemWaveforms', (_e, id: number, blob: Uint8Array) =>
  getLibrary().db.setStemWaveforms(id, blob),
);
ipcMain.handle('library:stemsNeedingWaveforms', (_e, limit?: number) =>
  getLibrary().db.stemsNeedingWaveforms(limit),
);
ipcMain.handle('library:unanalyzed', (_e, limit?: number) => getLibrary().unanalyzedTrackIds(limit));
ipcMain.handle('library:reanalyzeAll', () => getLibrary().reanalyzeAll());
ipcMain.handle('library:stemless', (_e, limit?: number) => getLibrary().db.stemlessTrackIds(limit));
// Save generated stems (a .stem.mp4 the renderer produced via WebGPU) next to the
// original track, and link it so playback prefers the 4 separable stems. Returns the
// written path. The original file is never touched.
ipcMain.handle('stems:save', async (_e, id: number, data: ArrayBuffer) => {
  const track = getLibrary().getTrack(id);
  if (!track) return null;
  const base = basename(track.location, extname(track.location));
  const stemPath = join(dirname(track.location), `${base}.stem.mp4`);
  await writeFile(stemPath, new Uint8Array(data));
  getLibrary().db.setStems(id, { stemPath });
  return stemPath;
});
ipcMain.handle('library:incrementPlay', (_e, id: number) => {
  getLibrary().incrementPlayCount(id);
  logHistory(id);
});
ipcMain.handle('track:cover', (_e, path: string) => getLibrary().getCover(path));

// IPC: save a recording (WAV ArrayBuffer) to disk. Defaults to a Recordings
// folder with a timestamped name; offers a Save dialog.
ipcMain.handle('recording:save', async (_e, bytes: ArrayBuffer, ext = 'wav', cueSheet?: string) => {
  const safeExt = /^(wav|flac|mp3|m4a|ogg|webm)$/.test(ext) ? ext : 'wav';
  const recDir = join(app.getPath('music'), 'MochaMix Recordings');
  await mkdir(recDir, { recursive: true }).catch(() => {});
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const defaultPath = join(recDir, `mix-${stamp}.${safeExt}`);
  const result = await dialog.showSaveDialog({
    title: 'Save recording',
    defaultPath,
    filters: [{ name: `${safeExt.toUpperCase()} audio`, extensions: [safeExt] }],
  });
  if (result.canceled || !result.filePath) {
    return null;
  }
  await writeFile(result.filePath, Buffer.from(bytes));
  if (safeExt!=="webm" && getLibrary().db.getSetting("archiveMix")==="1") await getLibrary().addFile(result.filePath);
  if (cueSheet) {
    const cuePath = result.filePath.replace(/\.[^./\\]+$/, '') + '.cue';
    await writeFile(cuePath, cueSheet.replace('__FILE__', basename(result.filePath)), 'utf8');
  }
  return result.filePath;
});
ipcMain.handle('library:readTrackById', async (_e, id: number, preferOriginal?: boolean) => {
  const track = getLibrary().getTrack(id);
  if (!track) {
    return null;
  }
  const exists = async (p: string | null | undefined): Promise<boolean> => {
    if (!p) return false;
    try {
      await access(p);
      return true;
    } catch {
      return false;
    }
  };
  const hasStem = await exists(track.stemPath);
  const hasOriginal = await exists(track.location);
  // Drop a stale stem link so the row stops showing "stems" if the file's gone.
  if (track.stemPath && !hasStem) getLibrary().db.clearStems(track.id);

  // Source selection:
  //  - PLAYBACK (default): prefer the .stem.mp4 (4 separable stems for mashups), else
  //    the original.
  //  - ANALYSIS (preferOriginal): prefer the ORIGINAL (smaller, decodes reliably; the
  //    5-track .stem.mp4 is bigger and some don't decode cleanly). BUT if the user has
  //    removed the original and kept only the .stem.mp4, fall back to the stem — its
  //    first track is the mixdown, which is exactly what analysis wants.
  let source: string;
  let isStem: boolean;
  if (preferOriginal) {
    if (hasOriginal) {
      source = track.location;
      isStem = false;
    } else if (hasStem) {
      source = track.stemPath!;
      isStem = true; // analyzing the .stem.mp4's mixdown (original is gone)
    } else {
      return null; // nothing on disk
    }
  } else {
    if (hasStem) {
      source = track.stemPath!;
      isStem = true;
    } else if (hasOriginal) {
      source = track.location;
      isStem = false;
    } else {
      return null;
    }
  }

  const buf = await readFile(source);
  const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  // Include the stored analysis (key/bpm/artist/etc) so the deck shows them immediately
  // on load without a metadata round-trip or a needless re-analysis.
  return {
    name: track.filename,
    data: arrayBuffer,
    path: source,
    isStem,
    meta: {
      title: track.title ?? undefined,
      artist: track.artist ?? undefined,
      album: track.album ?? undefined,
      key: track.key ?? undefined,
      bpm: track.bpm ?? undefined,
      ...getLibrary().preparation.deckFlags(id),
      firstBeatFrame: track.firstBeatFrame ?? undefined, // grid phase → correct beat align
    },
  };
});

// IPC: pick a folder + scan it, streaming progress back to the renderer.
ipcMain.on('library:sampleRate', (_e, rate: number) => {
  if (Number.isInteger(rate) && rate >= 8000 && rate <= 384000) getLibrary().scanSampleRate = rate;
});
ipcMain.handle('library:scan', async (e) => {
  const result = await dialog.showOpenDialog({
    title: 'Add music folder',
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }
  const root = result.filePaths[0]!;
  const summary = await getLibrary().scanDirectory(root, (p) => {
    e.sender.send('library:scanProgress', p);
  });
  // also drop any stem links whose file disappeared since last time
  await getLibrary().pruneMissingStems();
  return summary;
});

// IPC: sync the WHOLE library — re-walk every known root, add new, sweep deleted
// (Mixxx LibraryScanner model). No dialog; uses the stored directories.
ipcMain.handle('library:sync', async (e) => {
  return getLibrary().syncLibrary((p) => {
    e.sender.send('library:scanProgress', p);
  });
});
ipcMain.handle('library:directories', () => getLibrary().db.listDirectories());
ipcMain.handle('library:addDirectory', async (e) => {
  const result = await dialog.showOpenDialog({
    title: 'Add music folder',
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const root = result.filePaths[0]!;
  const summary = await getLibrary().scanDirectory(root, (p) => {
    e.sender.send('library:scanProgress', p);
  });
  await getLibrary().pruneMissingStems();
  return summary;
});
ipcMain.handle('library:removeDirectory', (_e, dir: string) => {
  getLibrary().db.removeDirectory(dir);
});
ipcMain.handle('settings:get', (_e, key: string) => getLibrary().db.getSetting(key));
ipcMain.handle('settings:set', (_e, key: string, value: string) =>
  getLibrary().db.setSetting(key, value),
);

import {discover,vote,linkRequest} from './cheerion.js'
import type {GigRequest} from '../shared/ipc.js'
app.whenReady().then(() => {
  // (WebGPU switches are set at module load above — too late if done here.)
  protocol.handle(SCHEME, handleAppProtocol);

  const mainWin = createWindow();
  driveWatcher.start();
  const home=process.env.CHEERION_HOME??join(app.getPath(HEADLESS?'userData':'home'),'Music','Cheerion')
  let scanning:ReturnType<typeof discover>|undefined
  const scan=()=>scanning??=discover(home,getLibrary()).then(r=>{
    if(r.added&&!mainWin.isDestroyed())mainWin.webContents.send('library:scanProgress',{scanned:r.added,added:r.added,current:'done'})
    return r
  }).finally(()=>{scanning=undefined})
  const watching=()=>getLibrary().db.getSetting('watchCheerion')==='1'
  const poll=()=>{if(watching())void scan().catch(e=>console.warn('Cheerion exports',e))}
  const timer=setInterval(poll,15000)
  mainWin.once('closed',()=>clearInterval(timer))
  mainWin.webContents.once('did-finish-load',poll)
  ipcMain.handle('liveLink',async(event,a)=>{
    if(event.sender!==mainWin.webContents)throw Error('Main window only')
    const reply=await linkRequest(home,getLibrary(),a)
    if(reply.command?.trackId)event.sender.send('library:scanProgress',{scanned:1,added:1,current:'done'})
    return reply
  })
  ipcMain.handle('gig',async(event,a:GigRequest)=>{
    if(event.sender!==mainWin.webContents)throw Error('Main window only')
    if(a.op==='watch')getLibrary().db.setSetting('watchCheerion',a.enabled?'1':'0')
    if(a.op==='rate')await vote(home,getLibrary(),a)
    const enabled=watching()
    return {enabled,...(a.op==='scan'||(a.op==='watch'&&enabled)?await scan():{})}
  })

  // MCP server (agents can DJ: load, sync, mix, record). Localhost only.
  const mcpSettings = manageMcp({
    window: () => (mainWin.isDestroyed() ? null : mainWin),
    query: (search) => getLibrary().query(search ? { search } : {}),
    recordingsDir: () => join(app.getPath(HEADLESS ? 'userData' : 'music'), 'MochaMix Recordings'),
    db: () => getLibrary().db,
    userMappingsDir: () => userControllersDir(),
    // Progress goes to the window like a UI scan, so the library view refreshes when an
    // agent adds a folder.
    scan: async (dir) => {
      const send = (p: unknown) => (mainWin.isDestroyed() ? undefined : mainWin.webContents.send('library:scanProgress', p));
      const r = await getLibrary().scanDirectory(dir, send);
      send({ scanned: 0, added: 0, current: 'done' });
      return r;
    },
  });
  ipcMain.handle('mcp:settings', (event, change) => {
    if (event.sender !== mainWin.webContents) throw new Error('Only the main window can configure MCP');
    return mcpSettings(change);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Closing the window quits the app — ON EVERY PLATFORM, including macOS. The usual Mac
// "stay resident in the dock" behavior is deliberately disabled (it's a DJ app, not a
// menu-bar utility — when you close it, it should fully exit and free the audio device).
app.on('window-all-closed', () => {
  app.quit();
});
ipcMain.handle('booth',(e,c)=>{
 if(!boothWindows.has(e.sender.id)||e.senderFrame!==e.sender.mainFrame)throw Error('Main window required')
 return booth(getLibrary().db,c)
})
app.on('will-quit',closeBooth)
