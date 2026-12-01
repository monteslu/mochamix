/*
 * DVS (timecode vinyl / CD) decoding for MochaMix: a thin wrapper over xwax's timecoder
 * (csrc/xwax, as patched in Mixxx, GPL-3), the decoder Mixxx uses. Runs in the audio
 * worklet on a deck's stereo input. Up to 4 decks; one timecoder each.
 *
 * Units follow Mixxx (vinylcontrolxwax.cpp): pitch is the platter speed ratio (1.0 =
 * 33 1/3 or 45 at the chosen speed, negative = backwards); position is the timecode
 * position in ms from the record start (-1 until the decoder has a valid fix).
 */

#include <stdlib.h>
#include "xwax/timecoder.h"

#define MAX_DECKS 4
#define MAX_FRAMES 4096

static const char *DEFS[] = {"serato_2a", "serato_2b", "serato_cd", "traktor_a", "traktor_b",
                             "mixvibes_v2", "mixvibes_7inch", "pioneer_a", "pioneer_b"};
#define NUM_DEFS (sizeof(DEFS) / sizeof(DEFS[0]))

static struct timecoder tcs[MAX_DECKS];
static int active[MAX_DECKS];
static short pcm[MAX_FRAMES * 2];
/* the worklet writes interleaved float stereo here, then calls dvs_submit */
static float in_buf[MAX_FRAMES * 2];

float *dvs_input(void) { return in_buf; }

/* (Re)start deck `deck` on timecode `def` (index into DEFS) at `speed` (1.0 = 33, 1.35 = 45).
 * Returns 0, or -1 on a bad argument / out of memory (the lookup table is ~3 MB per code). */
int dvs_init(int deck, int def, double speed, int sample_rate) {
  if (deck < 0 || deck >= MAX_DECKS || def < 0 || def >= (int)NUM_DEFS) return -1;
  struct timecode_def *d = timecoder_find_definition(DEFS[def]);
  if (!d) return -1;
  if (active[deck]) timecoder_clear(&tcs[deck]);
  timecoder_init(&tcs[deck], d, speed, (unsigned int)sample_rate, /*phono*/ false, /*legacy pitch*/ false);
  active[deck] = 1;
  return 0;
}

void dvs_stop(int deck) {
  if (deck < 0 || deck >= MAX_DECKS || !active[deck]) return;
  timecoder_clear(&tcs[deck]);
  active[deck] = 0;
}

/* Decode `frames` stereo frames from dvs_input(). */
void dvs_submit(int deck, int frames) {
  if (deck < 0 || deck >= MAX_DECKS || !active[deck]) return;
  if (frames > MAX_FRAMES) frames = MAX_FRAMES;
  for (int i = 0; i < frames * 2; i++) {
    float v = in_buf[i] * 32767.0f;
    pcm[i] = (short)(v > 32767.0f ? 32767 : v < -32768.0f ? -32768 : v);
  }
  timecoder_submit(&tcs[deck], pcm, (size_t)frames);
}

double dvs_pitch(int deck) { return active[deck] ? timecoder_get_pitch(&tcs[deck]) : 0.0; }

int dvs_position_ms(int deck) { return active[deck] ? timecoder_get_position(&tcs[deck], NULL) : -1; }
