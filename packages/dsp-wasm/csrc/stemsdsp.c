/*
 * stemsdsp.c - demucs STFT/iSTFT for stem separation, WASM+SIMD.
 *
 * The htdemucs ONNX graph runs 100% on the WebGPU EP; the remaining CPU cost of
 * separation is this windowed-FFT work, which was ~60% of separation wall time
 * in JS. KissFFT (the same vendored copy qm-dsp uses, here compiled with
 * kiss_fft_scalar=float for SIMD) does the math; JS keeps only the
 * tensor-layout shuffles.
 *
 * Conventions match the JS reference (packages/stems/src/vendor/demucs/fft.ts)
 * exactly: Hann window, forward scaled by 1/sqrt(n), inverse scaled by sqrt(n),
 * overlap-add normalized by the summed squared window (1e-8 guard). The
 * spectrum layout is frame-major (frame * numBins + bin), positive half only -
 * kiss_fftr's native shape, and numBins must equal fftSize/2 + 1 (the padded
 * demucs iSTFT geometry already is).
 */
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "kiss_fftr.h"

static kiss_fftr_cfg g_fwd = NULL;
static kiss_fftr_cfg g_inv = NULL;
static int g_fft_size = 0;
static float *g_window = NULL;      /* hann */
static float *g_win_sq = NULL;      /* hann^2 (overlap-add normalization) */
static float *g_win_inv_scaled = NULL; /* hann * sqrt(n) / n (inverse path, one mul) */
static float *g_frame = NULL;       /* time-domain scratch */
static kiss_fft_cpx *g_spec = NULL; /* one frame's positive-half spectrum */

static float *g_wsum = NULL; /* summed squared window over the output */
static int g_wsum_cap = 0;

static int ensure_cfg(int fft_size) {
  if (g_fft_size == fft_size) return 1;
  free(g_fwd);
  free(g_inv);
  free(g_window);
  free(g_win_sq);
  free(g_win_inv_scaled);
  free(g_frame);
  free(g_spec);
  g_fwd = kiss_fftr_alloc(fft_size, 0, NULL, NULL);
  g_inv = kiss_fftr_alloc(fft_size, 1, NULL, NULL);
  g_window = (float *)malloc(sizeof(float) * fft_size);
  g_win_sq = (float *)malloc(sizeof(float) * fft_size);
  g_win_inv_scaled = (float *)malloc(sizeof(float) * fft_size);
  g_frame = (float *)malloc(sizeof(float) * fft_size);
  g_spec = (kiss_fft_cpx *)malloc(sizeof(kiss_fft_cpx) * (fft_size / 2 + 1));
  if (!g_fwd || !g_inv || !g_window || !g_win_sq || !g_win_inv_scaled || !g_frame || !g_spec) {
    g_fft_size = 0;
    return 0;
  }
  /* kiss_fftri is unscaled (round trip = n*x): fold 1/n and the sqrt(n) iSTFT
   * scale into the window so the accumulate loop is a single multiply-add. */
  const double inv_scale = sqrt((double)fft_size) / (double)fft_size;
  for (int i = 0; i < fft_size; i++) {
    const float w = (float)(0.5 * (1.0 - cos((2.0 * M_PI * (double)i) / (double)fft_size)));
    g_window[i] = w;
    g_win_sq[i] = w * w;
    g_win_inv_scaled[i] = (float)((double)w * inv_scale);
  }
  g_fft_size = fft_size;
  return 1;
}

/*
 * Forward STFT: Hann-windowed frames every `hop`, each scaled by 1/sqrt(n).
 * out_real/out_imag are frame-major (numFrames x numBins). Returns numFrames,
 * or -1 on allocation failure.
 */
__attribute__((used)) int stems_stft(const float *signal, int sig_len, int fft_size, int hop,
                                     float *out_real, float *out_imag) {
  if (!ensure_cfg(fft_size)) return -1;
  const int num_frames = (sig_len - fft_size) / hop + 1;
  const int num_bins = fft_size / 2 + 1;
  const float scale = 1.0f / sqrtf((float)fft_size);
  for (int frame = 0; frame < num_frames; frame++) {
    const float *src = signal + frame * hop;
    for (int i = 0; i < fft_size; i++) g_frame[i] = src[i] * g_window[i];
    kiss_fftr(g_fwd, g_frame, g_spec);
    float *out_r = out_real + frame * num_bins;
    float *out_i = out_imag + frame * num_bins;
    for (int k = 0; k < num_bins; k++) {
      out_r[k] = g_spec[k].r * scale;
      out_i[k] = g_spec[k].i * scale;
    }
  }
  return num_frames;
}

/*
 * Inverse STFT with overlap-add + summed-squared-window normalization.
 * spec_real/spec_imag are frame-major positive-half spectra; numBins must be
 * fftSize/2+1 (kiss_fftr assumes a Hermitian negative half, which the JS
 * reference rebuilt explicitly). Writes out_len samples into out. Returns 0,
 * or -1 on geometry/allocation failure.
 */
__attribute__((used)) int stems_istft(const float *spec_real, const float *spec_imag, int num_frames,
                                      int num_bins, int fft_size, int hop, int out_len, float *out) {
  if (num_bins != fft_size / 2 + 1) return -1;
  if (!ensure_cfg(fft_size)) return -1;
  if (out_len > g_wsum_cap) {
    free(g_wsum);
    g_wsum = (float *)malloc(sizeof(float) * out_len);
    if (!g_wsum) {
      g_wsum_cap = 0;
      return -1;
    }
    g_wsum_cap = out_len;
  }
  memset(out, 0, sizeof(float) * out_len);
  memset(g_wsum, 0, sizeof(float) * out_len);

  for (int frame = 0; frame < num_frames; frame++) {
    const int start = frame * hop;
    if (start >= out_len) break;
    const float *src_r = spec_real + frame * num_bins;
    const float *src_i = spec_imag + frame * num_bins;
    for (int k = 0; k < num_bins; k++) {
      g_spec[k].r = src_r[k];
      g_spec[k].i = src_i[k];
    }
    kiss_fftri(g_inv, g_spec, g_frame);
    const int n = (fft_size < out_len - start) ? fft_size : (out_len - start);
    float *dst = out + start;
    float *wdst = g_wsum + start;
    for (int i = 0; i < n; i++) {
      dst[i] += g_frame[i] * g_win_inv_scaled[i];
      wdst[i] += g_win_sq[i];
    }
  }

  for (int i = 0; i < out_len; i++) {
    if (g_wsum[i] > 1e-8f) out[i] /= g_wsum[i];
  }
  return 0;
}

/*
 * Stereo downmix + polyphase windowed-sinc decimation to 16kHz (Whisper's
 * input rate). Same math as the JS reference in loukai's transcribeVocals:
 * Blackman-windowed sinc, fc = 0.9x the output Nyquist, 32-tap kernels, one
 * kernel per phase where src_rate/16000 = D/U reduced (44.1k -> 160 phases).
 * Returns the output length, or -1 when U exceeds the phase-table cap (the
 * caller falls back to its JS path).
 */
#define DM_HALF 16
#define DM_MAX_PHASES 1024
static float *g_dm_kernels = NULL; /* U x (2*DM_HALF+1) taps */
static int *g_dm_k0 = NULL;        /* per-phase first tap offset */
static int g_dm_D = 0, g_dm_U = 0;

__attribute__((used)) int stems_downmix16k(const float *left, const float *right, int n,
                                           int rate_num, int rate_den, float *out, int out_cap) {
  const int D = rate_num;  /* source rate / gcd */
  const int U = rate_den;  /* 16000 / gcd */
  if (U <= 0 || U > DM_MAX_PHASES || D <= 0) return -1;
  const double ratio = (double)D / (double)U;
  const int out_len = (int)(n / ratio);
  if (out_len > out_cap) return -1;

  if (D != g_dm_D || U != g_dm_U) {
    free(g_dm_kernels);
    free(g_dm_k0);
    const int taps_max = 2 * DM_HALF + 1;
    g_dm_kernels = (float *)malloc(sizeof(float) * U * taps_max);
    g_dm_k0 = (int *)malloc(sizeof(int) * U);
    if (!g_dm_kernels || !g_dm_k0) {
      g_dm_D = g_dm_U = 0;
      return -1;
    }
    const double fc = 0.9 * 0.5 / ratio;
    const double two_pi_fc = 2.0 * M_PI * fc;
    for (int p = 0; p < U; p++) {
      const double frac = (double)(p * D % U) / (double)U;
      const int k0 = (int)ceil(frac - DM_HALF);
      const int k1 = (int)floor(frac + DM_HALF);
      g_dm_k0[p] = k0;
      double wsum = 0.0;
      float *taps = g_dm_kernels + p * taps_max;
      for (int k = k0; k <= k1; k++) {
        const double x = k - frac;
        const double sinc = x == 0.0 ? two_pi_fc : sin(two_pi_fc * x) / x;
        const double warg = M_PI * (x + DM_HALF) / DM_HALF;
        const double win = 0.42 - 0.5 * cos(warg) + 0.08 * cos(2.0 * warg);
        taps[k - k0] = (float)(sinc * win);
        wsum += sinc * win;
      }
      if (wsum > 1e-12) {
        for (int t = 0; t <= k1 - k0; t++) taps[t] = (float)(taps[t] / wsum);
      }
      /* zero any unused tail so the fixed-width MAC loop is safe */
      for (int t = k1 - k0 + 1; t < taps_max; t++) taps[t] = 0.0f;
    }
    g_dm_D = D;
    g_dm_U = U;
  }

  const int taps_max = 2 * DM_HALF + 1;
  for (int i = 0; i < out_len; i++) {
    const long long num = (long long)i * D;
    const int base = (int)(num / U);
    const int p = (int)(num % U);
    const float *taps = g_dm_kernels + p * taps_max;
    const int kk0 = base + g_dm_k0[p];
    int lo = kk0 < 0 ? -kk0 : 0;
    int hi = taps_max;
    if (kk0 + hi > n) hi = n - kk0;
    float sum = 0.0f;
    for (int t = lo; t < hi; t++) {
      const int idx = kk0 + t;
      sum += 0.5f * (left[idx] + right[idx]) * taps[t];
    }
    out[i] = sum;
  }
  return out_len;
}
