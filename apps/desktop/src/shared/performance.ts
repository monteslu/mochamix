import { z } from 'zod';

const deck = z.number().int().min(1).max(4);
const unit = z.number().min(0).max(1);
const stem = z.enum(['drums', 'bass', 'other', 'vocals']);
const rate = z.number().min(-20).max(20);
const ms = z.number().int().min(15).max(4000);
export const performanceTools = {
  mixWindow: {
    description: 'Read upcoming hotcues, outro markers and track end. Plan a 4/4 fade ending at each target. Track positions are source seconds. Live countdowns assume current playback speed. Missing countdowns or variable tempo require manual timing. Refresh before mixing. Does not change playback.',
    inputSchema: { deck, bars: z.number().int().min(1).max(64).optional() },
  },
  scratch: {
    description:
      'Move the real platter locally, including reverse. Baby, chirp (volume cuts), backspin or custom signed speed steps. 1 = forward at normal speed. Slip returns to song time. stop releases an active gesture.',
    inputSchema: {
      deck,
      op: z.enum(['baby', 'chirp', 'backspin', 'custom', 'stop']),
      speed: z.number().min(0.1).max(8).optional(),
      strokeMs: ms.optional(),
      repeats: z.number().int().min(1).max(16).optional(),
      slip: z.boolean().optional(),
      steps: z
        .array(z.object({ rate, ms, cut: z.boolean().optional() }))
        .min(1)
        .max(64)
        .optional(),
    },
  },
  pads: {
    description:
      'List modes or inspect pads with mode. Press a numbered pad with optional modifier or timed hold. Includes hotcue, beatloop, beatjump, roll, slicer, sampler, padfx, keys and stems. Shift on a hotcue deletes it.',
    inputSchema: {
      deck,
      op: z.enum(['list', 'press']),
      mode: z.string().optional(),
      pad: z.number().int().min(1).max(8).optional(),
      modifier: z.enum(['shift', 'alt']).optional(),
      holdMs: ms.optional(),
    },
  },
  stemMix: {
    description:
      'Adjust a loaded stem by name, solo, restore all gains, or swap (deck instrumental + otherDeck vocals with sync and key matching). Set effect by name from fx catalog, or off.',
    inputSchema: {
      deck,
      op: z.enum(['status', 'set', 'solo', 'restore', 'swap']),
      stem: stem.optional(),
      otherDeck: deck.optional(),
      gain: unit.optional(),
      pitch: z.number().min(-12).max(12).optional(),
      effect: z.string().optional(),
      amount: unit.optional(),
      mix: unit.optional(),
    },
  },
  fx: {
    description:
      'List catalog, inspect or configure rack units 1-4, slots 1-3. Set effect, amount (unit metaknob), wet mix, slot enabled and optional deck routing (route true/false).',
    inputSchema: {
      op: z.enum(['catalog', 'status', 'set']),
      unit: deck.optional(),
      slot: z.number().int().min(1).max(3).optional(),
      deck: deck.optional(),
      effect: z.string().optional(),
      enabled: z.boolean().optional(),
      route: z.boolean().optional(),
      amount: unit.optional(),
      mix: unit.optional(),
    },
  },
  sampler: {
    description:
      'Load a library track by trackId, grab bars from a deck mix or stem, trigger, stop, eject or configure one of eight samplers.',
    inputSchema: {
      op: z.enum(['status', 'load', 'grab', 'trigger', 'stop', 'eject', 'set']),
      slot: z.number().int().min(1).max(8),
      trackId: z.number().int().positive().optional(),
      deck: deck.optional(),
      stem: stem.optional(),
      bars: z.number().int().min(1).max(32).optional(),
      volume: unit.optional(),
      repeat: z.boolean().optional(),
      sync: z.boolean().optional(),
    },
  },
  audience: {
    description:
      'Read the crowd brief and recent DJ feedback before choosing a track. Use brief or feedback only for direction supplied by the host. clear resets this session. No notes are saved to disk.',
    inputSchema: {
      op: z.enum(['read', 'brief', 'feedback', 'clear']),
      text: z.string().trim().min(1).max(1000).optional(),
    },
  },
};
export type PerformanceArgs = {
  [K in keyof typeof performanceTools]: z.infer<
    z.ZodObject<(typeof performanceTools)[K]['inputSchema']>
  >;
};
