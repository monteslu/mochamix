/**
 * AAC encode worker - runs ffmpeg-core's blocking exec() OFF the renderer main
 * thread so encoding stems never freezes the creator UI.
 *
 * Vite bundles this (rawr + glue) into a module-worker chunk; ffmpeg-core itself
 * stays OUT of the bundle, loaded at runtime from the same-origin /webgpu-assets/
 * path (vendored + LAN-cached by webgpuAssets.js). Single-thread core => no
 * SharedArrayBuffer, so no COOP/COEP cross-origin isolation needed.
 *
 * RPC via rawr (JSON-RPC over the worker postMessage transport): the page calls
 * peer.methods.encode(wav, bitrate) and gets back the AAC bytes.
 */

import rawr from 'rawr';
import { worker as workerTransport } from 'rawr/transports/worker';

let corePromise = null;

function getCore() {
  if (corePromise) return corePromise;
  corePromise = (async () => {
    // Same-origin runtime import; kept out of the Vite bundle so the 32MB wasm is
    // fetched + LAN-cached like the other WebGPU assets. Build the specifier as a
    // VARIABLE so Vite's static analyzer leaves it alone (a string literal would be
    // resolved at build time and fail).
    const coreUrl = ['', 'webgpu-assets', 'ffmpeg-core.js'].join('/');
    const mod = await import(/* @vite-ignore */ coreUrl);
    const createFFmpegCore = mod.default || mod;
    return createFFmpegCore({
      locateFile: (path) =>
        path.endsWith('.wasm') ? '/webgpu-assets/ffmpeg-core.wasm' : `/webgpu-assets/${path}`,
    });
  })();
  return corePromise;
}

/**
 * Encode a WAV blob's bytes to a single-track AAC-in-MP4 (.m4a).
 * @param {Uint8Array|ArrayBuffer|number[]} wav
 * @param {number} bitrate
 * @returns {Promise<Uint8Array>}
 */
async function encode(wav, bitrate = 192000) {
  const core = await getCore();
  const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
  const inName = `in_${Math.floor(performance.now())}_${bytes.length}.wav`;
  const outName = inName.replace(/\.wav$/, '.m4a');
  core.FS.writeFile(inName, bytes);
  try {
    // -c:a aac -> MP4 container (NOT raw ADTS) so stem-mp4's muxer accepts it. The
    // core prepends ./ffmpeg -nostdin -y, so we don't pass those.
    const rc = core.exec(
      '-i',
      inName,
      '-c:a',
      'aac',
      '-b:a',
      String(bitrate),
      '-movflags',
      '+faststart',
      outName
    );
    if (rc !== 0 && rc !== undefined) throw new Error(`ffmpeg-core exited ${rc}`);
    const out = core.FS.readFile(outName);
    return out instanceof Uint8Array ? out.slice() : new Uint8Array(out);
  } finally {
    try {
      core.FS.unlink(inName);
    } catch {
      /* ignore */
    }
    try {
      core.FS.unlink(outName);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Decode ANY audio file ffmpeg understands to stereo Float32 PCM at 44.1kHz
 * (the htdemucs training rate - ffmpeg resamples + up/downmixes in one pass).
 * Runs on the same cached core as encode, so decode+encode cost one 32MB load.
 * @param {Uint8Array|ArrayBuffer} fileBytes
 * @param {string} name original filename (extension hints the demuxer)
 * @returns {Promise<{left: ArrayBuffer, right: ArrayBuffer, frames: number, sampleRate: number}>}
 */
async function decode(fileBytes, name) {
  const core = await getCore();
  const bytes = fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes);
  const ext =
    String(name || '')
      .slice(String(name || '').lastIndexOf('.') + 1)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '') || 'bin';
  const inName = `dec_${Math.floor(performance.now())}_${bytes.length}.${ext}`;
  const outName = `${inName}.f32`;
  core.FS.writeFile(inName, bytes);
  try {
    const rc = core.exec('-i', inName, '-f', 'f32le', '-ac', '2', '-ar', '44100', outName);
    if (rc !== 0 && rc !== undefined) throw new Error(`ffmpeg-core decode exited ${rc}`);
    const out = core.FS.readFile(outName);
    const interleaved = new Float32Array(out.buffer, out.byteOffset, out.byteLength >> 2);
    const frames = interleaved.length >> 1;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = interleaved[2 * i];
      right[i] = interleaved[2 * i + 1];
    }
    return { left: left.buffer, right: right.buffer, frames, sampleRate: 44100 };
  } finally {
    try {
      core.FS.unlink(inName);
    } catch {
      /* ignore */
    }
    try {
      core.FS.unlink(outName);
    } catch {
      /* ignore */
    }
  }
}

/** ffmpeg arguments per recording format (output extension → codec args). */
const TRANSCODE_ARGS = {
  flac: ['-c:a', 'flac', '-compression_level', '5'],
  mp3: ['-c:a', 'libmp3lame', '-b:a', '320k'],
  m4a: ['-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart'],
  ogg: ['-c:a', 'libopus', '-b:a', '192k'],
};

/**
 * Transcode WAV bytes to a recording format (flac / mp3 / m4a / ogg-opus).
 * @param {Uint8Array|ArrayBuffer} wav
 * @param {'flac'|'mp3'|'m4a'|'ogg'} format
 * @returns {Promise<Uint8Array>}
 */
async function transcode(wav, format) {
  const args = TRANSCODE_ARGS[format];
  if (!args) throw new Error(`unsupported format ${format}`);
  const core = await getCore();
  const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
  const inName = `rec_${Math.floor(performance.now())}_${bytes.length}.wav`;
  const outName = inName.replace(/\.wav$/, `.${format}`);
  core.FS.writeFile(inName, bytes);
  try {
    const rc = core.exec('-i', inName, ...args, outName);
    if (rc !== 0 && rc !== undefined) throw new Error(`ffmpeg-core exited ${rc} (no ${format} encoder in this build?)`);
    const out = core.FS.readFile(outName);
    return out instanceof Uint8Array ? out.slice() : new Uint8Array(out);
  } finally {
    for (const n of [inName, outName]) {
      try {
        core.FS.unlink(n);
      } catch {
        /* ignore */
      }
    }
  }
}

rawr({ transport: workerTransport(), methods: { encode, decode, transcode } });
