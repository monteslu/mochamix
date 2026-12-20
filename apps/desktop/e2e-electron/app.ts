/**
 * Shared harness: launch the BUILT Electron app headless (ozone headless + SwiftShader, an
 * offscreen window: see HEADLESS in main.ts) with an isolated config dir, attach Playwright
 * over CDP, and talk to the app's MCP server to seed the library. Never touches the user's
 * real profile or display GPU.
 */
import { chromium, type Browser, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON = resolve(APP_DIR, '../../node_modules/electron/dist/electron');
export const DEMO_SONGS = join(APP_DIR, 'src/renderer/public/demo-songs');

/** Write a short 44.1k stereo 16-bit click track (kick-like blips on every beat). */
export function writeClickWav(path: string, seconds: number, bpm: number, tone = false): void {
  const sr = 44100;
  const frames = Math.round(seconds * sr);
  const data = Buffer.alloc(frames * 4);
  const beat = (60 / bpm) * sr;
  for (let i = 0; i < frames; i++) {
    const t = i % beat;
    const env = t < 2000 ? Math.exp(-t / 300) : 0;
    // tone: a steady 440 Hz (constant level, for level measurements); else a click track
    const v = tone
      ? Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 8000)
      : Math.round(env * Math.sin((2 * Math.PI * 60 * t) / sr) * 20000 + Math.sin((2 * Math.PI * 440 * i) / sr) * 1500);
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(sr * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([h, data]));
}

/** A folder of N click tracks at different tempos, inside the test profile. */
export function makeMusicFolder(profile: string, n = 3): string {
  const dir = join(profile, 'music');
  mkdirSync(dir, { recursive: true });
  const bpms = [120, 124, 128, 100, 90];
  for (let i = 0; i < n; i++) writeClickWav(join(dir, `click-${bpms[i]}.wav`), 20, bpms[i]!);
  return dir;
}

export interface Launched {
  page: Page;
  profile: string;
  mcp: (name: string, args: Record<string, unknown>) => Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown }>;
  close: () => Promise<void>;
}

async function waitFor<T>(fn: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch {
      /* not up yet */
    }
    if (Date.now() > end) throw new Error('timed out waiting for the app');
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function launchApp(profile?: string, extraArgs: string[] = [], extraEnv: Record<string, string> = {}): Promise<Launched> {
  const base = join(APP_DIR, 'test-results');
  mkdirSync(base, { recursive: true });
  const dir = profile ?? mkdtempSync(join(base, 'profile-'));
  // Fresh ports per launch, so a still-exiting previous instance can never collide.
  const CDP_PORT = 21000 + Math.floor(Math.random() * 4000);
  const MCP_PORT = CDP_PORT + 5000;
  const proc: ChildProcess = spawn(
    ELECTRON,
    [
      '--no-sandbox',
      '--ozone-platform=headless',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      `--remote-debugging-port=${CDP_PORT}`,
      ...extraArgs,
      APP_DIR,
    ],
    {
      cwd: APP_DIR,
      env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'config'), MOCHAMIX_MCP_PORT: String(MCP_PORT), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const log: string[] = [];
  proc.stdout?.on('data', (d) => log.push(String(d)));
  proc.stderr?.on('data', (d) => log.push(String(d)));

  let browser: Browser;
  let page: Page;
  try {
    // Attaching during Electron's initial navigation can stall the CDP
    // handshake for 30 seconds. Wait for the actual app target first.
    const endpoint = `http://127.0.0.1:${CDP_PORT}`;
    browser = await waitFor(async () => {
      const res = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(2000) });
      const targets = await res.json() as Array<{ type: string; url: string }>;
      if (!targets.some(t => t.type === 'page' && t.url.startsWith('app:'))) return undefined;
      return chromium.connectOverCDP(endpoint, { timeout: 5000 });
    }, 60_000);
    page = await waitFor(async () => browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('app:')), 60_000);
    await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => {});
    await page.waitForSelector('.app', { timeout: 30_000 });
    // The renderer may mount before the local server has finished binding.
    if (extraEnv.MOCHAMIX_MCP_PORT === undefined) {
      const settings = await page.evaluate(() => window.dj.mcpSettings!());
      if (!settings.enabled || settings.port !== MCP_PORT)
        throw new Error(settings.error || 'MCP did not bind to the isolated test port');
    }
  } catch (e) {
    proc.kill();
    throw new Error(`app did not start: ${String(e)}\n${log.join('').slice(-2000)}`);
  }

  let id = 0;
  const mcp: Launched['mcp'] = async (name, args) => {
    const res = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    });
    const text = await res.text();
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    return JSON.parse(line ? line.slice(5) : text);
  };
  const close = async () => {
    await browser.close().catch(() => {});
    // Wait for the app to really exit (it holds the CDP + MCP ports) before the next
    // launch; escalate to SIGKILL if it lingers.
    const exited = new Promise<void>((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once('exit', () => r())));
    proc.kill('SIGTERM');
    const t = setTimeout(() => proc.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(t);
  };
  return { page, profile: dir, mcp, close };
}
