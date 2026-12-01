/**
 * Declared-but-dead audit (lives in controller-host because controller mappings are who
 * gets fooled by a dead key). Every named control key in keys.ts must be referenced by some
 * engine/UI/controller code outside the control-bus package (as `XKeys.member` or as the
 * literal key string). A key that is declared but never read or written LOOKS implemented
 * to a controller mapping (the bus accepts the value) while doing nothing.
 *
 * KNOWN_GAPS lists the keys we know are unbacked, each with the reason. The test fails in
 * BOTH directions: a new dead key fails it, and so does a gap that got implemented but is
 * still listed here (remove it from the list when you wire it up).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');

const KNOWN_GAPS: Record<string, string> = {
  'EffectUnitKeys.enabled': 'unit-wide group_enabled master switch not wired (per-deck routing works)',
  'EffectKeys.buttonParam1': 'no built-in effect exposes a button parameter yet',
  'EffectKeys.buttonParam2': 'no built-in effect exposes a button parameter yet',
  'EffectKeys.buttonParam3': 'no built-in effect exposes a button parameter yet',
  'AppKeys.numSamplers': 'static count; samplers not implemented yet',
  'AppKeys.numPreviewDecks': 'static count; preview deck not implemented yet',
  'AppKeys.numMicrophones': 'static count published at boot (NUM_MICROPHONES)',
  'AppKeys.numAuxiliaries': 'static count published at boot (NUM_AUXILIARIES)',
  'InputKeys.orientation': 'mic/aux crossfader orientation not applied yet (inputs always go to the center)',
  'AppKeys.numDecks': 'static count published at boot from standardControls(numDecks)',
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (/node_modules|[/\\]dist|generated|[/\\]vendor[/\\]|control-bus/.test(p)) continue;
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(f) && !/\.test\./.test(f)) out.push(p);
  }
  return out;
}

function declaredKeys(): Array<{ id: string; value: string }> {
  const src = readFileSync(join(repo, 'packages/control-bus/src/keys.ts'), 'utf8');
  const out: Array<{ id: string; value: string }> = [];
  for (const m of src.matchAll(/export const (\w+Keys) = \{([\s\S]*?)\n\}/g)) {
    for (const mm of m[2]!.matchAll(/^\s*(\w+):\s*'([^']+)'/gm)) {
      out.push({ id: `${m[1]}.${mm[1]}`, value: mm[2]! });
    }
  }
  return out;
}

describe('control bus: no declared-but-dead keys', () => {
  const corpus = [...sourceFiles(join(repo, 'packages')), ...sourceFiles(join(repo, 'apps/desktop/src'))]
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n');
  const keys = declaredKeys();
  const isUsed = (k: { id: string; value: string }) =>
    corpus.includes(k.id) || corpus.includes(`'${k.value}'`) || corpus.includes(`"${k.value}"`);

  it('finds the key tables', () => {
    expect(keys.length).toBeGreaterThan(100);
  });

  it('every declared key is backed by code (or listed as a known gap)', () => {
    const dead = keys.filter((k) => !isUsed(k) && !(k.id in KNOWN_GAPS)).map((k) => k.id);
    expect(dead).toEqual([]);
  });

  it('every known gap is still a gap (remove it from KNOWN_GAPS once implemented)', () => {
    const fixed = keys.filter((k) => k.id in KNOWN_GAPS && isUsed(k)).map((k) => k.id);
    expect(fixed).toEqual([]);
  });
});
