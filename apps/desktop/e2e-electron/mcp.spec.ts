import { test, expect } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

const json = (r: { result?: { content?: Array<{ text?: string }> } }) => JSON.parse(r.result?.content?.[0]?.text ?? 'null');

test('MCP: control get/set/list, suggest, plan (saved + queued), lists, autodj', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile, 5) });
    await expect
      .poll(async () => (await page.evaluate(() => window.dj.libraryQuery({}))).filter((t) => t.bpm > 0).length, { timeout: 60_000 })
      .toBe(5);

    expect(json(await mcp('control', { op: 'set', group: '[Master]', key: 'crossfader', value: 0.5 })).value).toBeCloseTo(0.5);
    expect(json(await mcp('control', { op: 'list', group: '[AutoDJ]' }))).toHaveProperty('transition_time');
    expect(json(await mcp('control', { op: 'get', group: '[Nope]', key: 'x' })).error).toMatch(/unknown control/);

    const ids = (await page.evaluate(() => window.dj.libraryQuery({}))).map((t) => t.id);
    const sug = json(await mcp('suggest', { trackId: ids[0] }));
    expect(sug.length).toBeGreaterThan(0);

    const plan = json(await mcp('plan', { search: 'click', saveAs: 'MCP Set', queueAutoDj: true }));
    expect(plan.tracks.length).toBe(5);
    expect(plan.tracks[0].bpm).toBeLessThanOrEqual(plan.tracks[1].bpm);
    const lists = json(await mcp('lists', { op: 'list' }));
    expect(lists.playlists.map((p: { name: string }) => p.name)).toContain('MCP Set');
    const q = json(await mcp('autodj', { op: 'queue' }));
    expect(q.queue).toHaveLength(5);

    // natural-language mapping: an agent binds pad note 0x91/0x18 to echo-out on deck 1
    const bound = json(await mcp('mapping', { op: 'bind', status: 0x91, midino: 0x18, group: '[EffectRack1_EffectUnit1]', key: 'group_[Channel1]_enable', kind: 'button' }));
    expect(bound.controls).toBe(2); // note-on + its note-off
    expect(json(await mcp('mapping', { op: 'list' }))).toContain('agent.custom.midi.xml');
  } finally {
    await close();
  }
});
