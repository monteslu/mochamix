/**
 * Build the WASM DSP modules from csrc/ and emit them as base64-embedded .ts so
 * they can be instantiated SYNCHRONOUSLY inside an AudioWorklet (no fetch/import
 * available there). Requires emcc on PATH (source emsdk_env.sh first).
 *
 * Run: npm run build:wasm  (from packages/dsp-wasm)
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Recursively collect files under `dir` matching one of the extensions. */
function walkExt(dir, exts) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkExt(full, exts));
    else if (exts.some((x) => e.name.endsWith(x))) out.push(full);
  }
  return out;
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const csrc = join(root, 'csrc');
const wasmDir = join(root, 'wasm');
const genDir = join(root, 'src', 'generated');
mkdirSync(wasmDir, { recursive: true });
mkdirSync(genDir, { recursive: true });

const modules = [
  {
    name: 'resampler',
    src: 'resampler.c',
    exports: ['_resampler_pull', '_resampler_last_position', '_resampler_last_produced', '_malloc', '_free'],
    // The resampler holds the WHOLE track's stereo float source - a 3-min song is
    // ~66MB, well past the 32MB default. Without growth malloc returns 0 and the
    // heap.set() crashes with "offset is out of bounds" on load. Allow growth.
    growMemory: true,
  },
  {
    name: 'peaks',
    src: 'peaks.c',
    // Faithful Mixxx AnalyzerWaveform: Bessel-4 band split via FIDLIB + per-stride
    // max peaks, detail + overview in one pass. Compile FIDLIB in too. FIDLIB needs
    // a target macro - wasm is posix-like, so T_LINUX (what Mixxx uses on Linux).
    extraSrc: ['fidlib/fidlib.c'],
    defines: ['T_LINUX'],
    exports: ['_peaks_run', '_peaks_malloc', '_peaks_free'],
    growMemory: true,
    maxMemory: 402653184, // 384MB - fits a long track's peaks + band buffers
  },
  {
    name: 'stemsdsp',
    src: 'stemsdsp.c',
    // Demucs STFT/iSTFT for stem separation (the JS DSP was ~60% of separation
    // wall time). KissFFT in FLOAT (qmanalysis uses the same sources in double)
    // so -msimd128 vectorizes the butterflies. Fixed 32MB heap: peak live set is
    // ~17MB (spec in/out + signal + window-sum), and no growth keeps heap views
    // stable for the zero-copy JS wrapper.
    extraSrc: ['qm-dsp/ext/kissfft/kiss_fft.c', 'qm-dsp/ext/kissfft/tools/kiss_fftr.c'],
    includeDirs: ['qm-dsp/ext/kissfft', 'qm-dsp/ext/kissfft/tools'],
    defines: ['kiss_fft_scalar=float'],
    exports: ['_stems_stft', '_stems_istft', '_stems_downmix16k', '_malloc', '_free'],
    growMemory: false,
  },
  {
    name: 'dvs',
    src: 'dvs.c',
    // xwax's timecoder (as patched in Mixxx): DVS timecode decoding in the worklet.
    extraSrc: ['xwax/timecoder.c', 'xwax/lut.c', 'xwax/pitch_kalman.c'],
    includeDirs: ['xwax'],
    // release build like Mixxx's (no debug asserts in the lookup-table build)
    defines: ['NDEBUG'],
    exports: ['_dvs_input', '_dvs_init', '_dvs_stop', '_dvs_submit', '_dvs_pitch', '_dvs_position_ms', '_malloc', '_free'],
    // lookup tables are allocated per timecode on first use (~3 MB each)
    growMemory: true,
  },
  {
    name: 'qmanalysis',
    src: 'qmanalysis.cpp',
    // Mixxx's REAL analysis (Queen Mary DSP): GetKeyMode (key) + DetectionFunction/
    // TempoTrackV2 (beat) + DownBeat (real downbeats/measures). Compiles the whole
    // vendored qm-dsp subtree + KissFFT. C++ (emscripten handles it).
    glob: ['qm-dsp/dsp/**/*.cpp', 'qm-dsp/maths/**/*.cpp', 'qm-dsp/base/**/*.cpp', 'qm-dsp/ext/kissfft/**/*.c'],
    includeDirs: ['qm-dsp', 'qm-dsp/ext/kissfft', 'qm-dsp/ext/kissfft/tools'],
    // qm-dsp configures KissFFT for double precision (Mixxx: kiss_fft_scalar=double).
    defines: ['kiss_fft_scalar=double'],
    cpp: true,
    exports: [
      '_qm_analyze', '_qm_bpm', '_qm_first_beat_frame', '_qm_confidence', '_qm_key',
      '_qm_beat_count', '_qm_beat_frame', '_qm_downbeat_count', '_qm_downbeat_frame',
      '_qm_malloc', '_qm_free',
    ],
    growMemory: true,
    maxMemory: 402653184, // 384MB - fits a long track (mono) + qm-dsp working set
  },
];

// Optional filter: `node scripts/build-wasm.mjs stemsdsp` builds one module,
// so touching one C file doesn't churn the other committed generated blobs
// (emsdk version differences show up as huge base64 diffs).
const only = process.argv[2];

for (const m of modules) {
  if (only && m.name !== only) continue;
  const out = join(wasmDir, `${m.name}-standalone.wasm`);
  // Expand any glob dirs (qm-dsp) into concrete source files.
  const globSrcs = (m.glob ?? []).flatMap((g) => {
    const base = join(csrc, g.split('/**')[0]);
    const exts = g.endsWith('*.c') ? ['.c'] : ['.cpp', '.c'];
    return walkExt(base, exts);
  });
  const sources = [join(csrc, m.src), ...((m.extraSrc ?? []).map((s) => join(csrc, s))), ...globSrcs];
  console.log(`compiling ${m.src} (+${sources.length - 1} deps) → ${m.name}-standalone.wasm (SIMD, O3)`);
  execFileSync(
    m.cpp ? 'em++' : 'emcc',
    [
      ...sources,
      ...((m.includeDirs ?? []).flatMap((d) => ['-I', join(csrc, d)])),
      ...((m.defines ?? []).map((d) => `-D${d}`)),
      '-O3',
      '-msimd128',
      '--no-entry',
      // qm-dsp uses throw in a couple of spots; keep exceptions for C++ modules
      // (offline analysis, not perf-critical re: exception support).
      ...(m.cpp ? ['-std=c++17'] : []),
      '-s', 'STANDALONE_WASM=1',
      '-s', `EXPORTED_FUNCTIONS=${JSON.stringify(m.exports)}`,
      '-s', `ALLOW_MEMORY_GROWTH=${m.growMemory ? 1 : 0}`,
      '-s', 'INITIAL_MEMORY=33554432',
      // Per-module heap cap. Analysis modules run in a POOL of N workers, so N × this
      // is reserved address space - 512MB × 7 helped exhaust the renderer mid-scan.
      // Cap those at maxMemory (256MB, ample for a track + qm-dsp); others default 512MB.
      ...(m.growMemory ? ['-s', `MAXIMUM_MEMORY=${m.maxMemory ?? 536870912}`] : []),
      '-o', out,
    ],
    { stdio: 'inherit' },
  );

  const bytes = readFileSync(out);
  const b64 = bytes.toString('base64');
  const ts = `/* AUTO-GENERATED from csrc/${m.src} by scripts/build-wasm.mjs. Do not edit. */
/* eslint-disable */
export const ${m.name}WasmBase64 = '${b64}';
`;
  const dest = join(genDir, `${m.name}-wasm.ts`);
  writeFileSync(dest, ts);
  console.log(`wrote ${dest} (${b64.length} b64 chars, ${bytes.length} wasm bytes)`);
}

console.log('done.');
