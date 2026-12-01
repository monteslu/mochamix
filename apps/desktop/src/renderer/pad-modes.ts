/**
 * Performance pad modes — the descriptor model behind PadGrid. Each mode describes a row of
 * pads as data: what each pad shows, the bus control(s) it reflects/drives, and what a
 * press / shift-press does. This is the one source of truth so adding a mode (or wiring a
 * controller's pad-mode button later) is a data change, not new UI.
 *
 * Modes here reuse controls we ALREADY have (stems / hotcue / beatloop / beatjump), so this
 * is mostly plumbing, not new engine work. Stems mode collapses the old StemRow into pads.
 */

import {
  deck as deckGroup,
  DeckKeys,
  hotcueActivateKey,
  hotcueClearKey,
  hotcueEnabledKey,
  hotcueSetKey,
  hotcueSetLoopKey,
  hotcueColorKey,
  hotcueTypeKey,
  HOTCUE_TYPE_LOOP,
  beatloopActivateKey,
  sampler,
  SamplerKeys,
  NUM_SAMPLERS,
  effectUnit,
  effectSlot,
  effectGroupEnableKey,
  EffectKeys,
  EffectUnitKeys,
  type ControlBus,
  type Group,
  type Key,
} from '@dj/control-bus';
import { STEM_COLORS } from '@dj/waveform';
import { EFFECT_CATALOG } from '@dj/audio-engine';
import { shortestStepsToCompatibleKey, transposeKey } from '@dj/analysis';
import { otherDeck } from './deck-utils.js';

/** A single pad's spec for the current mode + deck. */
export interface PadSpec {
  /** Short text on the pad. */
  label: string;
  /** Accent color (stem color etc.), or undefined for the mode's default. */
  color?: string;
  /** Hover tooltip — self-documenting pads (better than blank hardware). */
  title: string;
  /** Bus controls whose CHANGE should re-render this pad (for lit/dim state). */
  watch: Array<{ group: Group; key: Key }>;
  /** Is the pad "on/lit" right now? (read from the bus). */
  isActive: (bus: ControlBus) => boolean;
  /** Press action. */
  press: (bus: ControlBus) => void;
  /** Optional shift-press (e.g. clear hotcue, solo stem). */
  shift?: (bus: ControlBus) => void;
  /** Optional alt/option-press (e.g. save a loop on a hotcue pad). */
  alt?: (bus: ControlBus) => void;
  /** Called when a held pad is let go (roll, slicer, pad FX). */
  release?: (bus: ControlBus) => void;
  /** Live accent color from the bus (overrides `color`). */
  colorOf?: (bus: ControlBus) => string | undefined;
  /** Live label (e.g. a hotcue's stored name); `labels` = the deck's hotcue labels. */
  labelOf?: (bus: ControlBus, labels: ReadonlyArray<string | null>) => string;
  /** Right-click menu (structurally compatible with ContextMenu's MenuItem). */
  menu?: (bus: ControlBus, actions: PadActions) => PadMenuItem[];
}

export interface PadMenuItem {
  label?: string;
  onClick?: () => void;
  items?: PadMenuItem[];
  separator?: boolean;
  disabled?: boolean;
  icon?: string;
}

/** UI-side actions a pad menu can request (they need React: prompts, persistence). */
export interface PadActions {
  renameHotcue: (hotcueIndex: number) => void;
  /** Sampler pad: load the highlighted library track; false if nothing is selected. */
  loadSelectionToSampler: (samplerIndex: number) => boolean;
  /** Sampler pad: grab `bars` of a stem (0-3) or the mix of deck `d` into a slot. */
  grabToSampler: (d: number, stem: number | 'mix', bars: number, samplerIndex: number) => void;
  /** Sampler pad display name. */
  samplerName: (samplerIndex: number) => string;
}

/** Hotcue color palette (Serato/rekordbox-like 16 colors), 0xRRGGBB. */
export const HOTCUE_PALETTE: Array<{ name: string; rgb: number }> = [
  { name: 'Red', rgb: 0xff5a5a },
  { name: 'Orange', rgb: 0xffb84d },
  { name: 'Yellow', rgb: 0xf5e04b },
  { name: 'Green', rgb: 0x4ade80 },
  { name: 'Teal', rgb: 0x2dd4bf },
  { name: 'Cyan', rgb: 0x42d4f4 },
  { name: 'Blue', rgb: 0x37b6ff },
  { name: 'Indigo', rgb: 0x6c7cff },
  { name: 'Purple', rgb: 0xa78bfa },
  { name: 'Magenta', rgb: 0xe879f9 },
  { name: 'Pink', rgb: 0xf472b6 },
  { name: 'White', rgb: 0xf2f2ff },
];

export function rgbToCss(rgb: number): string {
  return `#${(rgb & 0xffffff).toString(16).padStart(6, '0')}`;
}

export interface PadMode {
  id: string;
  label: string; // mode-selector button text
  hint: string; // mode-selector tooltip
  /** Pads for a deck. Length ≤ 8; fewer pads (stems = 4) render in the first slots. */
  pads: (deckIndex: number) => PadSpec[];
  /** When false, the mode is unavailable for this deck (e.g. Stems on a non-stem track). */
  available?: (bus: ControlBus, deckIndex: number) => boolean;
}

// Stem pads: name + color come from the canonical STEM_COLORS palette (so pad == wave ==
// fader and a theme recolors all of them at once); gain key + icon are pad-specific.
const STEM_GAINS = [DeckKeys.stemGain0, DeckKeys.stemGain1, DeckKeys.stemGain2, DeckKeys.stemGain3];
/** Per-stem key shift (semitones, on top of the deck's key shift): e.g. re-key a borrowed vocal. */
const STEM_PITCH = [DeckKeys.stemPitch0, DeckKeys.stemPitch1, DeckKeys.stemPitch2, DeckKeys.stemPitch3];
const STEM_ICONS = ['🥁', '🎸', '🎹', '🎤'];
const STEMS = STEM_COLORS.map((s, i) => ({
  gain: STEM_GAINS[i]!,
  name: s.name,
  icon: STEM_ICONS[i]!,
  color: s.hex,
}));

const muted = (bus: ControlBus, g: Group, key: Key) => bus.get(g, key) <= 0.001;

/** Stems mode: 4 pads = the 4 stems. Press = mute/unmute toggle (lit = playing). Shift =
 *  solo (and shift again restores all). Plus 4 combo pads: acapella / instrumental /
 *  drums-only / no-drums — one-press multi-stem mixes (VirtualDJ-style). */
const stemsMode: PadMode = {
  id: 'stems',
  label: 'STEMS',
  hint: 'Stems — mute/solo drums/bass/other/vocals + acapella/instrumental combos (needs a stems track)',
  available: (bus, d) => bus.get(deckGroup(d + 1), DeckKeys.hasStems) > 0.5,
  pads: (d) => {
    const g = deckGroup(d + 1);
    const allGains = STEMS.map((s) => s.gain);
    const setAll = (bus: ControlBus, on: boolean[]) =>
      allGains.forEach((k, j) => bus.set(g, k, on[j] ? 1 : 0));
    const isSolo = (bus: ControlBus, i: number) =>
      !muted(bus, g, allGains[i]!) && allGains.every((k, j) => (j === i ? !muted(bus, g, k) : muted(bus, g, k)));

    const STEM_FX_CHOICES = ['echo', 'reverb', 'filter', 'flanger', 'phaser', 'gate', 'bitcrusher'];
    const fxOn = (bus: ControlBus, i: number) => Math.round(bus.get(g, DeckKeys.stemFxStem)) === i;
    const stemPads: PadSpec[] = STEMS.map((s, i) => ({
      label: `${s.icon} ${s.name}`, // icon + name — stems are the primary identity
      color: s.color,
      title: `${s.name} stem — click to mute/unmute, shift-click to solo, alt-click for Stem FX on just this stem, right-click for more`,
      labelOf: (bus) => `${s.icon} ${s.name}${fxOn(bus, i) ? ' ✦' : ''}`,
      alt: (bus) => bus.set(g, DeckKeys.stemFxStem, fxOn(bus, i) ? -1 : i),
      menu: (bus) => [
        {
          label: `Stem FX on ${s.name}`,
          icon: '✦',
          items: [
            ...STEM_FX_CHOICES.map((id) => ({
              label: `${fxOn(bus, i) && EFFECT_CATALOG[Math.round(bus.get(g, DeckKeys.stemFxEffect))] === id ? '✓ ' : ''}${id[0]!.toUpperCase()}${id.slice(1)}`,
              onClick: () => {
                bus.set(g, DeckKeys.stemFxEffect, EFFECT_CATALOG.indexOf(id));
                bus.set(g, DeckKeys.stemFxStem, i);
              },
            })),
            { separator: true },
            ...[0.25, 0.5, 0.75, 1].map((a) => ({
              label: `Amount ${Math.round(a * 100)}%`,
              onClick: () => bus.set(g, DeckKeys.stemFxAmount, a),
            })),
            { separator: true },
            { label: 'Stem FX off', disabled: !fxOn(bus, i), onClick: () => bus.set(g, DeckKeys.stemFxStem, -1) },
          ],
        },
        {
          label: `${s.name} key${Math.round(bus.get(g, STEM_PITCH[i]!)) ? ` (${bus.get(g, STEM_PITCH[i]!) > 0 ? '+' : ''}${Math.round(bus.get(g, STEM_PITCH[i]!))})` : ''}`,
          icon: '♯',
          items: [
            ...[-2, -1, 1, 2].map((st) => ({
              label: `${st > 0 ? '+' : ''}${st} semitone${Math.abs(st) === 1 ? '' : 's'}`,
              onClick: () => bus.set(g, STEM_PITCH[i]!, Math.max(-12, Math.min(12, Math.round(bus.get(g, STEM_PITCH[i]!)) + st))),
            })),
            { separator: true },
            { label: 'Original key', onClick: () => bus.set(g, STEM_PITCH[i]!, 0) },
          ],
        },
        ...(i === 3
          ? [
              {
                label: `Vocal swap with deck ${otherDeck(bus, d) + 1}`,
                icon: '⇄',
                onClick: () => stemSwap(bus, d, otherDeck(bus, d)),
              },
            ]
          : []),
      ],
      watch: [...allGains.map((k) => ({ group: g, key: k })), { group: g, key: DeckKeys.stemFxStem }],
      isActive: (bus) => !muted(bus, g, s.gain), // lit = playing
      press: (bus) => bus.set(g, s.gain, muted(bus, g, s.gain) ? 1 : 0),
      shift: (bus) => {
        if (isSolo(bus, i)) setAll(bus, [true, true, true, true]);
        else setAll(bus, STEMS.map((_, j) => j === i));
      },
    }));

    // combo pads (one-press stem mixes). 4x2 pads have room for full words.
    // Row order: drums only → drumless → instrumental → acapella (least → most vocal).
    const combos: Array<{ label: string; title: string; on: boolean[] }> = [
      { label: '🥁 DRUMS ONLY', title: 'Drums only (mutes bass, other, vocals)', on: [true, false, false, false] },
      { label: '🚫🥁 DRUMLESS', title: 'Drumless — everything but drums', on: [false, true, true, true] },
      { label: '🎹 INSTRUMENTAL', title: 'Instrumental — everything but vocals', on: [true, true, true, false] },
      { label: '🎤 ACAPELLA', title: 'Acapella — vocals only (mutes drums, bass, other)', on: [false, false, false, true] },
    ];
    const comboPads: PadSpec[] = combos.map((c) => ({
      label: c.label,
      title: c.title,
      watch: allGains.map((k) => ({ group: g, key: k })),
      isActive: (bus) => allGains.every((k, j) => !muted(bus, g, k) === c.on[j]),
      press: (bus) => setAll(bus, c.on),
    }));

    return [...stemPads, ...comboPads];
  },
};

/**
 * Stem Swap (VirtualDJ-style): this deck becomes the instrumental, the other deck the
 * acapella, and the other deck is beat-synced and key-matched to this one, so its vocal
 * sits on top of this beat.
 */
export function stemSwap(bus: ControlBus, d: number, other: number): void {
  const g = deckGroup(d + 1);
  const o = deckGroup(other + 1);
  [1, 1, 1, 0].forEach((on, j) => bus.set(g, STEM_GAINS[j]!, on));
  [0, 0, 0, 1].forEach((on, j) => bus.set(o, STEM_GAINS[j]!, on));
  bus.set(o, DeckKeys.beatsync, 1);
  const ks = bus.get(g, DeckKeys.fileKeyNum);
  const ko = bus.get(o, DeckKeys.fileKeyNum);
  if (ks && ko) bus.set(o, DeckKeys.pitch, shortestStepsToCompatibleKey(ko, transposeKey(ks, Math.round(bus.get(g, DeckKeys.pitch)))));
}

/** Hot Cue mode: 8 pads. Press empty = set, press set = jump (a saved loop engages),
 *  alt = save a loop, shift = clear, right-click = rename / color / save loop / clear. */
const hotcueMode: PadMode = {
  id: 'hotcue',
  label: 'CUES',
  hint: 'Hot Cues — set / jump to 8 cue points (alt-click saves a loop, shift-click clears, right-click to rename or recolor)',
  pads: (d) => {
    const g = deckGroup(d + 1);
    return Array.from({ length: 8 }, (_, i): PadSpec => {
      const n = i + 1;
      const isSet = (bus: ControlBus) => bus.get(g, hotcueEnabledKey(n)) > 0.5;
      const isLoop = (bus: ControlBus) => bus.get(g, hotcueTypeKey(n)) === HOTCUE_TYPE_LOOP;
      return {
        label: String(n),
        title: `Hot cue ${n} — click an empty pad to SET a cue here (alt-click saves a LOOP); click a set pad to JUMP; shift-click to CLEAR; right-click to rename or recolor`,
        watch: [
          { group: g, key: hotcueEnabledKey(n) },
          { group: g, key: hotcueColorKey(n) },
          { group: g, key: hotcueTypeKey(n) },
        ],
        isActive: isSet,
        colorOf: (bus) => {
          const c = bus.get(g, hotcueColorKey(n));
          return isSet(bus) && c ? rgbToCss(c) : undefined;
        },
        labelOf: (bus, labels) => {
          const name = labels[i];
          const loop = isSet(bus) && isLoop(bus) ? '⟳ ' : '';
          return name ? `${loop}${name}` : `${loop}${n}`;
        },
        press: (bus) =>
          isSet(bus) ? bus.set(g, hotcueActivateKey(n), 1) : bus.set(g, hotcueSetKey(n), 1),
        alt: (bus) => bus.set(g, hotcueSetLoopKey(n), 1),
        shift: (bus) => bus.set(g, hotcueClearKey(n), 1),
        menu: (bus, actions) => [
          { label: isSet(bus) ? 'Move cue here' : 'Set cue here', onClick: () => bus.set(g, hotcueSetKey(n), 1) },
          { label: 'Save loop here', icon: '⟳', onClick: () => bus.set(g, hotcueSetLoopKey(n), 1) },
          { separator: true },
          { label: 'Rename…', disabled: !isSet(bus), onClick: () => actions.renameHotcue(i) },
          {
            label: 'Color',
            disabled: !isSet(bus),
            items: HOTCUE_PALETTE.map((p) => ({
              label: p.name,
              icon: '●',
              onClick: () => bus.set(g, hotcueColorKey(n), p.rgb),
            })),
          },
          { separator: true },
          { label: 'Clear', disabled: !isSet(bus), onClick: () => bus.set(g, hotcueClearKey(n), 1) },
        ],
      };
    });
  },
};

/** Beat Loop mode: 8 pads = beat sizes; press toggles that beatloop (lit while looping). */
const BEATLOOP_SIZES = [0.25, 0.5, 1, 2, 4, 8, 16, 32] as const;
const beatloopMode: PadMode = {
  id: 'beatloop',
  label: 'LOOP',
  hint: 'Beat Loops — one-press loops from 1/4 to 32 beats',
  pads: (d) => {
    const g = deckGroup(d + 1);
    return BEATLOOP_SIZES.map((size): PadSpec => ({
      label: size < 1 ? `1/${1 / size}` : String(size),
      title: `${size < 1 ? `1/${1 / size}` : size}-beat loop — click to set + enable; lights while looping at this size`,
      watch: [
        { group: g, key: DeckKeys.loopEnabled },
        { group: g, key: DeckKeys.beatloopSize },
      ],
      isActive: (bus) =>
        bus.get(g, DeckKeys.loopEnabled) > 0.5 && bus.get(g, DeckKeys.beatloopSize) === size,
      press: (bus) => bus.set(g, beatloopActivateKey(size), 1),
    }));
  },
};

/** Beat Jump mode: back/forward PAIRS next to each other (rekordbox style), ordered so the
 *  most-useful jumps come FIRST — a 4-pad controller (which only reaches pads 1-4) then gets
 *  ◀4 4▶ ◀8 8▶ (both directions, the common sizes); an 8-pad unit also gets the small ◀1 1▶
 *  ◀2 2▶. In the 4-col grid that lays out as:
 *    row1: ◀4  4▶  ◀8  8▶
 *    row2: ◀1  1▶  ◀2  2▶  */
const BEATJUMP_ORDER = [4, 8, 1, 2] as const; // size order: most-useful first
const beatjumpMode: PadMode = {
  id: 'beatjump',
  label: 'JUMP',
  hint: 'Beat Jump — skip back/forward by N beats while playing (pads paired ◀ N / N ▶; biggest/most-useful first for 4-pad controllers)',
  pads: (d) => {
    const g = deckGroup(d + 1);
    const pad = (beats: number): PadSpec => ({
      label: beats < 0 ? `◀ ${-beats}` : `${beats} ▶`,
      title: `Beat jump — skip ${Math.abs(beats)} beat${Math.abs(beats) === 1 ? '' : 's'} ${beats > 0 ? 'forward ▶' : '◀ back'} (keeps playing, no loop)`,
      watch: [],
      isActive: () => false,
      press: (bus) => bus.set(g, DeckKeys.beatjump, beats),
    });
    // back/forward pair per size, most-useful sizes first → 4-pad units get the best subset.
    return BEATJUMP_ORDER.flatMap((s) => [pad(-s), pad(s)]);
  },
};

/** Roll mode: hold a pad = a slip loop roll of that size; release lands back in time. */
const ROLL_SIZES = [1 / 16, 1 / 8, 1 / 4, 1 / 2, 1, 2, 4, 8] as const;
const fracLabel = (b: number) => (b < 1 ? `1/${Math.round(1 / b)}` : String(b));
const rollMode: PadMode = {
  id: 'roll',
  label: 'ROLL',
  hint: 'Loop Roll: hold a pad to stutter-loop 1/16 to 8 beats; let go and the track carries on in time (slip)',
  pads: (d) => {
    const g = deckGroup(d + 1);
    return ROLL_SIZES.map((size): PadSpec => ({
      label: fracLabel(size),
      title: `Hold: ${fracLabel(size)}-beat roll`,
      watch: [
        { group: g, key: DeckKeys.loopEnabled },
        { group: g, key: DeckKeys.beatloopSize },
      ],
      isActive: (bus) => bus.get(g, DeckKeys.loopEnabled) > 0.5 && bus.get(g, DeckKeys.beatloopSize) === size,
      press: (bus) => {
        bus.set(g, DeckKeys.beatloopSize, size);
        bus.set(g, DeckKeys.beatlooprollActivate, 1);
      },
      release: (bus) => bus.set(g, DeckKeys.beatlooprollActivate, 0),
    }));
  },
};

/**
 * Slicer: the 8 beats around the playhead are 8 slices; hold a pad to play that slice as a
 * 1-beat slip roll (Serato Slicer feel); release to fall back into the timeline.
 */
const slicerMode: PadMode = {
  id: 'slicer',
  label: 'SLICER',
  hint: 'Slicer: the current 8 beats become 8 pads; hold one to replay that beat, let go to return in time',
  pads: (d) => {
    const g = deckGroup(d + 1);
    return Array.from({ length: 8 }, (_, i): PadSpec => ({
      label: String(i + 1),
      title: `Hold: replay beat ${i + 1} of the current 8-beat phrase`,
      watch: [{ group: g, key: DeckKeys.slipEnabled }],
      isActive: () => false,
      press: (bus) => {
        const bpm = bus.get(g, DeckKeys.fileBpm);
        const frames = bus.get(g, DeckKeys.trackSamples);
        const sr = bus.get(g, DeckKeys.trackSampleRate) || 48000;
        if (!(bpm > 0) || !(frames > 0)) return;
        const beat = (60 / bpm) * sr;
        const fb = Math.max(0, bus.get(g, DeckKeys.firstBeatFrame));
        const pos = bus.get(g, DeckKeys.playPosition) * frames;
        const phraseStart = fb + Math.floor((pos - fb) / (beat * 8)) * beat * 8;
        bus.set(g, DeckKeys.slipEnabled, 1);
        bus.set(g, DeckKeys.playPosition, Math.max(0, phraseStart + i * beat) / frames);
        bus.set(g, DeckKeys.beatloopSize, 1);
        bus.set(g, DeckKeys.beatloopActivate, 1);
      },
      release: (bus) => {
        bus.set(g, DeckKeys.loopExit, 1);
        bus.set(g, DeckKeys.slipEnabled, 0); // snap back to the ghost position
      },
    }));
  },
};

/** Sampler: 8 pads = sampler slots 1-8 (shared by both decks). */
const samplerMode: PadMode = {
  id: 'sampler',
  label: 'SAMPLER',
  hint: 'Sampler: tap a loaded pad to fire it (shift stops). Right-click an empty pad to load the selected track or GRAB bars of a stem from this deck',
  pads: (d) =>
    Array.from({ length: NUM_SAMPLERS }, (_, i): PadSpec => {
      const sg = sampler(i + 1);
      const loaded = (bus: ControlBus) => bus.get(sg, SamplerKeys.trackLoaded) > 0.5;
      return {
        label: `S${i + 1}`,
        title: `Sampler ${i + 1}: tap to play from the start, shift-click to stop, right-click to load / grab / eject`,
        watch: [
          { group: sg, key: SamplerKeys.play },
          { group: sg, key: SamplerKeys.trackLoaded },
          { group: sg, key: SamplerKeys.repeat },
        ],
        isActive: (bus) => bus.get(sg, SamplerKeys.play) > 0.5,
        colorOf: (bus) => (loaded(bus) ? '#c07a2c' : undefined),
        labelOf: (bus) => (loaded(bus) ? `${bus.get(sg, SamplerKeys.repeat) > 0.5 ? '⟳ ' : ''}S${i + 1}` : `+ ${i + 1}`),
        press: (bus) => {
          if (loaded(bus)) bus.set(sg, SamplerKeys.cueGotoAndPlay, 1);
        },
        shift: (bus) => bus.set(sg, SamplerKeys.cueGotoAndStop, 1),
        menu: (bus, actions) => {
          const stemNames = STEM_COLORS.map((s) => s.name);
          const grab = (bars: number) => [
            ...stemNames.map((n, si) => ({ label: n, onClick: () => actions.grabToSampler(d, si, bars, i) })),
            { label: 'Full mix', onClick: () => actions.grabToSampler(d, 'mix', bars, i) },
          ];
          return [
            { label: loaded(bus) ? actions.samplerName(i) || `Sampler ${i + 1}` : `Sampler ${i + 1} (empty)`, disabled: true },
            { separator: true },
            { label: 'Load the selected library track', icon: '▣', onClick: () => void actions.loadSelectionToSampler(i) },
            { label: `Grab 1 bar from deck ${d + 1}`, icon: '✂', items: grab(1) },
            { label: `Grab 2 bars from deck ${d + 1}`, icon: '✂', items: grab(2) },
            { label: `Grab 4 bars from deck ${d + 1}`, icon: '✂', items: grab(4) },
            { separator: true },
            { label: `${bus.get(sg, SamplerKeys.repeat) > 0.5 ? '✓ ' : ''}Loop`, onClick: () => bus.set(sg, SamplerKeys.repeat, bus.get(sg, SamplerKeys.repeat) > 0.5 ? 0 : 1) },
            { label: `${bus.get(sg, SamplerKeys.syncEnabled) > 0.5 ? '✓ ' : ''}Follow deck tempo`, onClick: () => bus.set(sg, SamplerKeys.syncEnabled, bus.get(sg, SamplerKeys.syncEnabled) > 0.5 ? 0 : 1) },
            { label: 'Eject', disabled: !loaded(bus), onClick: () => bus.set(sg, SamplerKeys.eject, 1) },
          ];
        },
      };
    }),
};

/**
 * Pad FX: hold a pad = a momentary effect on this deck (FX unit 4 is the pad-FX unit):
 * it loads the effect, routes the deck through it fully wet, and un-routes on release.
 */
const PAD_FX: Array<{ label: string; effect: string; super1: number; mix: number }> = [
  { label: 'ECHO', effect: 'echo', super1: 0.6, mix: 0.5 },
  { label: 'REVERB', effect: 'reverb', super1: 0.5, mix: 0.5 },
  { label: 'FLANGER', effect: 'flanger', super1: 0.7, mix: 0.7 },
  { label: 'PHASER', effect: 'phaser', super1: 0.7, mix: 0.7 },
  { label: 'GATE', effect: 'gate', super1: 0.9, mix: 1 },
  { label: 'TREMOLO', effect: 'tremolo', super1: 0.8, mix: 1 },
  { label: 'CRUSH', effect: 'bitcrusher', super1: 0.7, mix: 0.8 },
  { label: 'FILTER', effect: 'filter', super1: 0.25, mix: 1 },
];
const PAD_FX_UNIT = 4;
const padFxMode: PadMode = {
  id: 'padfx',
  label: 'PAD FX',
  hint: 'Pad FX: hold a pad for a momentary effect (tempo-synced), let go to drop it',
  pads: (d) => {
    const g = deckGroup(d + 1);
    const ug = effectUnit(PAD_FX_UNIT);
    const sg = effectSlot(PAD_FX_UNIT, 1);
    const route = effectGroupEnableKey(g);
    return PAD_FX.map((fx): PadSpec => ({
      label: fx.label,
      title: `Hold: ${fx.label.toLowerCase()} on deck ${d + 1}`,
      watch: [{ group: ug, key: route }],
      isActive: () => false,
      press: (bus) => {
        bus.set(sg, EffectKeys.loadedEffect, EFFECT_CATALOG.indexOf(fx.effect));
        bus.set(sg, EffectKeys.enabled, 1);
        bus.set(ug, EffectUnitKeys.super1, fx.super1);
        bus.set(ug, EffectUnitKeys.mix, fx.mix);
        bus.set(ug, route, 1);
      },
      release: (bus) => bus.set(ug, route, 0),
    }));
  },
};

/** Keys (pitch play): pads shift the deck -3..+4 semitones and jump to hot cue 1. */
const KEY_STEPS = [-3, -2, -1, 0, 1, 2, 3, 4] as const;
const keysMode: PadMode = {
  id: 'keys',
  label: 'KEYS',
  hint: 'Keys (pitch play): play hot cue 1 at a different key per pad, -3 to +4 semitones',
  pads: (d) => {
    const g = deckGroup(d + 1);
    return KEY_STEPS.map((st): PadSpec => ({
      label: st > 0 ? `+${st}` : String(st),
      title: `Play hot cue 1 shifted ${st} semitone${Math.abs(st) === 1 ? '' : 's'} (keylock keeps the tempo)`,
      watch: [{ group: g, key: DeckKeys.pitch }],
      isActive: (bus) => Math.round(bus.get(g, DeckKeys.pitch)) === st,
      press: (bus) => {
        bus.set(g, DeckKeys.pitch, st);
        if (bus.get(g, hotcueEnabledKey(1)) > 0.5) bus.set(g, hotcueActivateKey(1), 1);
      },
      shift: (bus) => bus.set(g, DeckKeys.pitch, 0),
    }));
  },
};

/** All pad modes, in selector order. */
export const PAD_MODES: PadMode[] = [
  hotcueMode,
  beatloopMode,
  rollMode,
  beatjumpMode,
  slicerMode,
  samplerMode,
  padFxMode,
  keysMode,
  stemsMode,
];
