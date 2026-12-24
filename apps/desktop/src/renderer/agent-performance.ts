import { mixWindow } from './mix-window.js';
import { getDeckTrack } from './deck-state.js';
import { EFFECT_CATALOG, type Engine } from '@dj/audio-engine';
import {
  deck,
  DeckKeys as D,
  sampler,
  effectUnit,
  effectSlot,
  effectGroupEnableKey,
  type ControlBus,
} from '@dj/control-bus';
import type { PerformanceArgs } from '../shared/performance.js';
import { PAD_MODES, stemSwap } from './pad-modes.js';
import { grabToSampler, loadFileToSampler } from './sampler-loader.js';
import { getDeckAudio } from './deck-audio.js';
import { NUM_DECKS } from './deck-count.js';

const stems = ['drums', 'bass', 'other', 'vocals'];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function effectIndex(name: string) {
  const index = EFFECT_CATALOG.indexOf(name);
  if (index < 0) throw new Error('Unknown effect. Use fx catalog.');
  return index;
}

let brief = '';
let feedback: { text: string; at: string; tracks: string[] }[] = [];
export function audience(a: PerformanceArgs['audience']) {
  if (a.op === 'clear') {
    brief = '';
    feedback = [];
  }
  if (a.op === 'brief' || a.op === 'feedback') {
    if (!a.text?.trim()) throw new Error('Enter a crowd note');
    if (a.op === 'brief') brief = a.text;
    else {
      const tracks = Array.from({ length: NUM_DECKS }, (_, d) => getDeckAudio(d)?.title ?? '');
      feedback = [...feedback.slice(-19), { text: a.text, at: new Date().toISOString(), tracks }];
    }
  }
  if (a.op !== 'read') window.dispatchEvent(new Event('audience-change'));
  return { brief, feedback };
}

export function createPerformance(bus: ControlBus, engine: Engine) {
  const gestures = new Map<number, AbortController>();
  function channel(n: number | undefined, loaded = false) {
    if (!n || n > NUM_DECKS) throw new Error('Choose a deck in the active layout');
    const g = deck(n);
    if (loaded && (!bus.get(g, D.trackLoaded) || bus.get(g, D.loading)))
      throw new Error('Deck is not ready');
    return g;
  }
  return {
    audience,
    mixWindow(a: PerformanceArgs['mixWindow']) {
      const g = channel(a.deck, true);
      const track = getDeckTrack(a.deck - 1);
      return {
        deck: a.deck,
        title: track.title,
        ...mixWindow((key) => bus.get(g, key), track.hotcueLabels, a.bars ?? 8),
      };
    },
    title: (n: number) => getDeckAudio(n - 1)?.title,
    async scratch(a: PerformanceArgs['scratch']) {
      const g = channel(a.deck);
      if (a.op === 'stop') {
        gestures.get(a.deck)?.abort();
        return { stopped: true };
      }
      channel(a.deck, true);
      if (gestures.has(a.deck) || bus.get(g, D.scratching))
        throw new Error('Platter is already held');
      const rate = a.speed ?? (a.op === 'backspin' ? 3 : 1);
      const ms = a.strokeMs ?? (a.op === 'backspin' ? 450 : 140);
      const steps: { rate: number; ms: number; cut?: boolean }[] | undefined =
        a.op === 'custom'
          ? a.steps
          : a.op === 'backspin'
            ? [{ rate: -rate, ms }]
            : [
                { rate, ms },
                { rate: -rate, ms, cut: a.op === 'chirp' },
              ];
      if (!steps?.length) throw new Error('Custom scratch needs steps');
      const repeats = a.repeats ?? 1;
      const duration = repeats * steps.reduce((n, s) => n + s.ms, 0);
      if (duration > 15000) throw new Error('Limit a scratch gesture to 15 seconds');
      const controller = new AbortController();
      gestures.set(a.deck, controller);
      const slip = bus.get(g, D.slipEnabled);
      const volume = bus.get(g, D.volume);
      let cut = false;
      const release = () => {
        if (!gestures.delete(a.deck)) return;
        bus.set(g, D.scratchRate, 0);
        bus.set(g, D.scratching, 0);
        if (cut && bus.get(g, D.volume) === 0) bus.set(g, D.volume, volume);
        if (a.slip !== undefined) bus.set(g, D.slipEnabled, slip);
      };
      controller.signal.addEventListener('abort', release, { once: true });
      const off = bus.connect(g, D.loading, (v) => {
        if (v) controller.abort();
      });
      try {
        if (a.slip !== undefined) bus.set(g, D.slipEnabled, Number(a.slip));
        bus.set(g, D.scratching, 1);
        let deadline = performance.now();
        for (let i = 0; i < repeats; i++)
          for (const step of steps) {
            if (controller.signal.aborted) return { stopped: true };
            if (cut !== !!step.cut) {
              cut = !!step.cut;
              bus.set(g, D.volume, cut ? 0 : volume);
            }
            const start = deadline;
            deadline += step.ms;
            // Ease into each change of direction while keeping the gesture on its original clock.
            const initial = bus.get(g, D.scratchRate);
            const ramp = a.op === 'custom' ? 0 : Math.min(step.ms * 0.25, 35);
            for (let k = 1; k <= 3 && ramp > 0; k++) {
              if (controller.signal.aborted) return { stopped: true };
              bus.set(
                g,
                D.scratchRate,
                initial + (step.rate - initial) * (0.5 - 0.5 * Math.cos((Math.PI * k) / 4)),
              );
              await wait(Math.max(0, start + (ramp * k) / 3 - performance.now()));
            }
            if (controller.signal.aborted) return { stopped: true };
            bus.set(g, D.scratchRate, step.rate);
            await wait(Math.max(0, deadline - performance.now()));
          }
        return { stopped: controller.signal.aborted, durationMs: duration };
      } finally {
        off();
        if (!controller.signal.aborted) release();
      }
    },
    async pads(a: PerformanceArgs['pads']) {
      const d = a.deck - 1;
      channel(a.deck);
      const modes = PAD_MODES.filter((m) => !m.available || m.available(bus, d));
      if (!a.mode && a.op === 'list') return modes.map((m) => ({ mode: m.id, hint: m.hint }));
      const mode = modes.find((m) => m.id === a.mode);
      if (!mode) throw new Error('Mode unavailable. List pads for this deck.');
      const pads = mode.pads(d);
      const list = () =>
        pads.map((p, i) => ({
          pad: i + 1,
          label: p.label,
          title: p.title,
          active: p.isActive(bus),
          hold: !!p.release,
          shift: !!p.shift,
          alt: !!p.alt,
        }));
      if (a.op === 'list') return list();
      const pad = pads[(a.pad ?? 0) - 1];
      const press = pad?.[a.modifier ?? 'press'];
      if (!pad || !press) throw new Error('Unavailable pad or modifier');
      try {
        press(bus);
        if (pad.release && !a.modifier) await wait(a.holdMs ?? 200);
      } finally {
        if (!a.modifier) pad.release?.(bus);
      }
      return list();
    },
    stemMix(a: PerformanceArgs['stemMix']) {
      const g = channel(a.deck, true);
      if (!bus.get(g, D.hasStems)) throw new Error('No stems on this deck');
      const i = stems.indexOf(a.stem ?? '');
      if (a.op === 'swap') {
        const other = channel(a.otherDeck, true);
        if (g === other || !bus.get(other, D.hasStems))
          throw new Error('Choose a different stem deck');
        stemSwap(bus, a.deck - 1, a.otherDeck! - 1);
      } else if (a.op === 'solo' || a.op === 'restore') {
        if (a.op === 'solo' && i < 0) throw new Error('Choose a stem');
        stems.forEach((_, j) =>
          bus.set(g, 'stem_gain_' + j, Number(a.op === 'restore' || i === j)),
        );
      } else if (a.op === 'set') {
        if (i < 0) throw new Error('Choose a stem');
        if (a.effect !== undefined) {
          if (a.effect !== 'off') bus.set(g, D.stemFxEffect, effectIndex(a.effect));
          bus.set(g, D.stemFxStem, a.effect === 'off' ? -1 : i);
        }
        if (a.amount !== undefined) bus.set(g, D.stemFxAmount, a.amount);
        if (a.mix !== undefined) bus.set(g, D.stemFxMix, a.mix);
        if (a.gain !== undefined) bus.set(g, 'stem_gain_' + i, a.gain);
        if (a.pitch !== undefined) bus.set(g, 'stem_pitch_' + i, a.pitch);
      }
      return Object.fromEntries(
        Object.entries(bus.list(g)).filter(([key]) => key.startsWith('stem_')),
      );
    },
    fx(a: PerformanceArgs['fx']) {
      if (a.op === 'catalog') return EFFECT_CATALOG;
      const unit = effectUnit(a.unit ?? 1);
      const slot = effectSlot(a.unit ?? 1, a.slot ?? 1);
      if (a.op === 'set') {
        const route = a.route !== undefined ? effectGroupEnableKey(channel(a.deck)) : undefined;
        if (a.effect !== undefined) bus.set(slot, 'loaded_effect', effectIndex(a.effect));
        if (a.enabled !== undefined) bus.set(slot, 'enabled', Number(a.enabled));
        if (a.mix !== undefined) bus.set(unit, 'mix', a.mix);
        if (a.amount !== undefined) bus.set(unit, 'super1', a.amount);
        if (route) bus.set(unit, route, Number(a.route));
      }
      return {
        unit: bus.list(unit),
        slot: bus.list(slot),
        effect: EFFECT_CATALOG[bus.get(slot, 'loaded_effect')],
      };
    },
    async sampler(a: PerformanceArgs['sampler']) {
      const group = sampler(a.slot);
      if (a.op === 'load') {
        if (!a.trackId) throw new Error('Supply a library trackId');
        const file = await window.dj.readTrackById(a.trackId);
        if (!file) throw new Error('Track unavailable');
        await engine.start();
        await loadFileToSampler(engine, a.slot - 1, file);
      } else if (a.op === 'grab') {
        channel(a.deck, true);
        grabToSampler(
          engine,
          bus,
          a.deck! - 1,
          a.stem ? stems.indexOf(a.stem) : 'mix',
          a.bars ?? 1,
          a.slot - 1,
        );
      } else if (a.op === 'set') {
        if (a.volume !== undefined) bus.set(group, 'volume', a.volume);
        if (a.repeat !== undefined) bus.set(group, 'repeat', Number(a.repeat));
        if (a.sync !== undefined) bus.set(group, 'sync_enabled', Number(a.sync));
      } else if (a.op !== 'status') {
        const key = { trigger: 'cue_gotoandplay', stop: 'start_stop', eject: 'eject' }[a.op];
        bus.set(group, key, 1);
        bus.set(group, key, 0);
      }
      return bus.list(group);
    },
  };
}
