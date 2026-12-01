/**
 * WebGPU asset resolver (Node-only). The in-browser stem generator loads its libs
 * (onnxruntime-web, demucs-web, ffmpeg-core) and ONNX models same-origin from
 * /webgpu-assets/* and /webgpu-models/*. This module downloads each asset once into
 * a cache dir and returns the local file path; the dev server (vite) and Electron
 * (app:// protocol) both stream from here. Ported from loukai webgpuAssets.
 *
 * IMPORTANT: import this ONLY from main/Node (it uses node:fs/https). The renderer
 * never imports it - it just fetches the served URLs.
 */

import { existsSync, mkdirSync, statSync, renameSync, createWriteStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, platform } from 'node:os';
import https from 'node:https';

const ORT_VER = '1.27.0';
const FFMPEG_CORE_VER = '0.12.10';
// transformers.js (lyrics transcription, Whisper); pairs with ORT 1.27 like loukai's creator
const TF_VER = '3.8.1';
const CDN = 'https://cdn.jsdelivr.net/npm';
const HF = 'https://huggingface.co';

/**
 * Library assets served at /webgpu-assets/<key>. The demucs runner itself is no
 * longer here - it's vendored + bundled (packages/stems/src/vendor/demucs), so
 * only onnxruntime-web (which fetches its own .wasm) and ffmpeg-core remain.
 */
const ASSETS: Record<string, string> = {
  'ort.webgpu.bundle.min.mjs': `${CDN}/onnxruntime-web@${ORT_VER}/dist/ort.webgpu.bundle.min.mjs`,
  'ort.bundle.min.mjs': `${CDN}/onnxruntime-web@${ORT_VER}/dist/ort.bundle.min.mjs`,
  'ort-wasm-simd-threaded.asyncify.wasm': `${CDN}/onnxruntime-web@${ORT_VER}/dist/ort-wasm-simd-threaded.asyncify.wasm`,
  'ort-wasm-simd-threaded.asyncify.mjs': `${CDN}/onnxruntime-web@${ORT_VER}/dist/ort-wasm-simd-threaded.asyncify.mjs`,
  'ort-wasm-simd-threaded.jsep.wasm': `${CDN}/onnxruntime-web@${ORT_VER}/dist/ort-wasm-simd-threaded.jsep.wasm`,
  'ort-wasm-simd-threaded.jsep.mjs': `${CDN}/onnxruntime-web@${ORT_VER}/dist/ort-wasm-simd-threaded.jsep.mjs`,
  // its own bundled ORT imports ort.bundle.min.mjs (above) relative to this same dir
  'transformers.min.js': `${CDN}/@huggingface/transformers@${TF_VER}/dist/transformers.min.js`,
  'ffmpeg-core.js': `${CDN}/@ffmpeg/core@${FFMPEG_CORE_VER}/dist/esm/ffmpeg-core.js`,
  'ffmpeg-core.wasm': `${CDN}/@ffmpeg/core@${FFMPEG_CORE_VER}/dist/esm/ffmpeg-core.wasm`,
};

/** The fast single htdemucs model (served at /webgpu-models/htdemucs.onnx). */
const HTDEMUCS_URL = `${HF}/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx`;

/**
 * Mixed-precision htdemucs (fp16 with Conv/ConvTranspose kept fp32), split into
 * 21 chained pieces + a manifest (126MB total vs 173MB fp32): identical output
 * to fp32 (per-stem corr >0.9998), ~2.4x faster, and each piece is a ~10-30ms
 * GPU submission so a playing deck's UI keeps its frame rate during generation
 * (one monolithic session was a 100-200ms uninterruptible burst). Re-export
 * recipe: loukai webgpu-ft-export safe16 wrapper, ORT offline BASIC optimization
 * while still fp32 (folds constants while CPU kernels exist), then per-piece
 * convert_float_to_float16(op_block_list=[Conv, ConvTranspose]); the split and
 * manifest come from split_model_n.py (anchored at encoder/transformer/decoder
 * sub-blocks, chain validated bit-exact against the monolith in fp32).
 */
const HF_MODEL_REPO = `${HF}/monteslu/htdemucs-web-onnx/resolve/main`;
const MODEL_MANIFEST = 'htdemucs_split_manifest.json';
const MODEL_PIECES = Array.from({ length: 21 }, (_, i) => `htdemucs_p${String(i).padStart(2, '0')}.onnx`);
const MODEL_FILES = [MODEL_MANIFEST, ...MODEL_PIECES];

/**
 * Static-hosting rewrites (web.mochamix.org on Netlify has no middleware): each same-origin
 * /webgpu-assets/* and /webgpu-models/* path proxies to its pinned upstream. netlify.toml
 * carries exactly these (a test keeps them in sync).
 */
export function webgpuProxyRules(): Array<{ from: string; to: string }> {
  return [
    ...Object.entries(ASSETS).map(([k, url]) => ({ from: `/webgpu-assets/${k}`, to: url })),
    { from: '/webgpu-models/*', to: `${HF_MODEL_REPO}/:splat` },
  ];
}

const MIME: Record<string, string> = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.onnx': 'application/octet-stream',
};

export function mimeFor(name: string): string {
  const ext = name.slice(name.lastIndexOf('.'));
  return MIME[ext] ?? 'application/octet-stream';
}

function cacheBase(): string {
  const plat = platform();
  if (plat === 'darwin') return join(homedir(), 'Library', 'Application Support');
  if (plat === 'win32') return join(homedir(), 'AppData', 'Local');
  return join(homedir(), '.cache');
}

function cacheDir(): string {
  const base = cacheBase();
  const current = join(base, 'mochamix', 'webgpu');
  // Reuse the pre-rename 'dj-app' cache if it exists (these are large downloaded models -
  // don't force a re-download just because the app was renamed). Otherwise use the new dir.
  const legacy = join(base, 'dj-app', 'webgpu');
  if (existsSync(current)) return current;
  if (existsSync(legacy)) return legacy;
  return current;
}

/** Reports bytes received / total (total may be 0 if the server omits content-length). */
export type DownloadProgress = (received: number, total: number) => void;

function download(
  url: string,
  destPath: string,
  redirects = 5,
  onProgress?: DownloadProgress,
): Promise<void> {
  return new Promise((resolve, reject) => {
    mkdirSync(dirname(destPath), { recursive: true });
    const req = https.get(url, (res) => {
      const code = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        if (redirects <= 0) return reject(new Error('too many redirects'));
        res.resume();
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        download(next, destPath, redirects - 1, onProgress).then(resolve, reject);
        return;
      }
      if (code !== 200) {
        res.resume();
        reject(new Error(`HTTP ${code} for ${url}`));
        return;
      }
      const total = parseInt(res.headers['content-length'] ?? '0', 10) || 0;
      let received = 0;
      if (onProgress) {
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          onProgress(received, total);
        });
      }
      const tmp = `${destPath}.part`;
      const out = createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          try {
            renameSync(tmp, destPath);
            resolve();
          } catch (e) {
            reject(e as Error);
          }
        });
      });
      out.on('error', reject);
    });
    req.on('error', reject);
  });
}

/**
 * Ensure the stem-separation model (manifest + all chain pieces) is cached,
 * reporting aggregate download progress. Called BEFORE generation so the UI can
 * show a "downloading model (one-time)" indicator instead of a stuck 0% bar.
 * No-op (resolves immediately) if everything is already cached.
 */
export async function ensureModel(onProgress?: DownloadProgress): Promise<void> {
  const missing = MODEL_FILES.filter((f) => {
    const dest = join(cacheDir(), 'models', f);
    return !existsSync(dest) || statSync(dest).size === 0;
  });
  if (missing.length === 0) return;
  // Aggregate progress across files: per-file byte counts summed; totals settle
  // as each file's content-length arrives, so report against the running sum.
  const received = new Map<string, number>();
  const totals = new Map<string, number>();
  const report = () => {
    if (!onProgress) return;
    let rx = 0;
    let tot = 0;
    for (const v of received.values()) rx += v;
    for (const v of totals.values()) tot += v;
    onProgress(rx, totals.size === missing.length ? tot : 0);
  };
  await Promise.all(
    missing.map((f) =>
      download(`${HF_MODEL_REPO}/${f}`, join(cacheDir(), 'models', f), 5, (rx, tot) => {
        received.set(f, rx);
        totals.set(f, tot);
        report();
      }),
    ),
  );
}

/**
 * Resolve a /webgpu-assets/<key> request to a local cached file path (downloading
 * once). Returns null for unknown keys.
 */
export async function resolveAsset(key: string): Promise<string | null> {
  if (key.includes('..') || !Object.prototype.hasOwnProperty.call(ASSETS, key)) return null;
  const dest = join(cacheDir(), 'assets', key);
  if (existsSync(dest) && statSync(dest).size > 0) return dest;
  await download(ASSETS[key]!, dest);
  return dest;
}

/**
 * Resolve a /webgpu-models/<rel> request to a local cached file path. htdemucs.onnx
 * maps to the demucs ONNX; anything else proxies HuggingFace (model trees).
 */
export async function resolveModel(rel: string): Promise<string | null> {
  if (!rel || rel.includes('..')) return null;
  const dest = join(cacheDir(), 'models', rel);
  if (existsSync(dest) && statSync(dest).size > 0) return dest;
  const upstream = MODEL_FILES.includes(rel)
    ? `${HF_MODEL_REPO}/${rel}`
    : rel === 'htdemucs.onnx'
      ? HTDEMUCS_URL
      : `${HF}/${rel}`;
  if (!upstream.startsWith('https://huggingface.co/')) return null;
  await download(upstream, dest);
  return dest;
}

/** True for any path this resolver serves (so callers can route on it). */
export function isWebGpuPath(pathname: string): boolean {
  return pathname.startsWith('/webgpu-assets/') || pathname.startsWith('/webgpu-models/');
}

/** Resolve any /webgpu-assets|models/* pathname to {file, mime} or null. */
export async function resolveWebGpuPath(
  pathname: string,
): Promise<{ file: string; mime: string } | null> {
  if (pathname.startsWith('/webgpu-assets/')) {
    const key = decodeURIComponent(pathname.slice('/webgpu-assets/'.length));
    const file = await resolveAsset(key);
    return file ? { file, mime: mimeFor(key) } : null;
  }
  if (pathname.startsWith('/webgpu-models/')) {
    const rel = decodeURIComponent(pathname.slice('/webgpu-models/'.length));
    const file = await resolveModel(rel);
    return file ? { file, mime: mimeFor(rel) } : null;
  }
  return null;
}
