import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webgpuProxyRules } from './asset-server.js';

// The static web demo proxies the stem model + runtime files same-origin through Netlify
// rewrites; they must match the versions the app actually loads.
describe('netlify.toml WebGPU proxy rules', () => {
  const toml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../netlify.toml'), 'utf8');
  it('has a status-200 proxy for every asset and the model repo, before the SPA fallback', () => {
    for (const r of webgpuProxyRules()) {
      const block = `from = "${r.from}"\n  to = "${r.to}"\n  status = 200`;
      expect(toml, r.from).toContain(block);
      expect(toml.indexOf(block)).toBeLessThan(toml.indexOf('to = "/index.html"'));
    }
  });
});
