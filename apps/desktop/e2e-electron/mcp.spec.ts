import { test, expect } from '@playwright/test';
import { launchApp, makeMusicFolder } from './app.js';

const json = (r: { result?: { content?: Array<{ text?: string }> } }) =>
  JSON.parse(r.result?.content?.[0]?.text ?? 'null');

test('MCP: control get/set/list, suggest, plan (saved + queued), lists, autodj', async () => {
  const { page, mcp, close, profile } = await launchApp();
  try {
    await mcp('library', { op: 'addFolder', path: makeMusicFolder(profile, 5) });
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.dj.libraryQuery({}))).filter((t) => t.bpm > 0).length,
        { timeout: 60_000 },
      )
      .toBe(5);

    expect(
      json(await mcp('control', { op: 'set', group: '[Master]', key: 'crossfader', value: 0.5 }))
        .value,
    ).toBeCloseTo(0.5);
    expect(json(await mcp('control', { op: 'list', group: '[AutoDJ]' }))).toHaveProperty(
      'transition_time',
    );
    expect(json(await mcp('control', { op: 'get', group: '[Nope]', key: 'x' })).error).toMatch(
      /unknown control/,
    );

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
    const bound = json(
      await mcp('mapping', {
        op: 'bind',
        status: 0x91,
        midino: 0x18,
        group: '[EffectRack1_EffectUnit1]',
        key: 'group_[Channel1]_enable',
        kind: 'button',
      }),
    );
    expect(bound.controls).toBe(2); // note-on + its note-off
    expect(json(await mcp('mapping', { op: 'list' }))).toContain('agent.custom.midi.xml');
  } finally {
    await close();
  }
});

test('agent reads live feedback, performs a scratch, pads, FX and samples and checks a mix', async () => {
  const { page, mcp, close, profile } = await launchApp();
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    json(await mcp(name, args));
  const get = async (key: string) =>
    (await call('control', { op: 'get', group: '[Channel1]', key })).value;
  try {
    await page.getByText('DJ notes', { exact: false }).first().click();
    await page.getByLabel('DJ note').fill('Disco crowd');
    await page.getByText('Set crowd brief').click();
    await page.getByLabel('DJ note').fill('They like this');
    await page.getByLabel('DJ note').press('Enter');
    expect(await call('audience', { op: 'read' })).toMatchObject({
      brief: 'Disco crowd',
      feedback: [{ text: 'They like this' }],
    });
    await page.keyboard.press('Escape');
    expect(await call('control', { op: 'groups' })).toContain('[Channel1]');
    expect(
      await call('control', { op: 'describe', group: '[Channel1]', filter: 'scratch2' }),
    ).toHaveLength(2);
    expect((await call('mix', { op: 'check' })).ready).toBe(false);
    expect(
      await call('library', { op: 'addFolder', path: makeMusicFolder(profile, 2) }),
    ).toHaveProperty('scanned');
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.dj.libraryQuery({}))).filter((t) => t.bpm > 0).length,
      )
      .toBe(2);
    const ids = await page.evaluate(async () =>
      (await window.dj.libraryQuery({})).map((t) => t.id),
    );
    for (const deck of [1, 2])
      expect((await call('deck', { deck, op: 'load', trackId: ids[deck - 1] })).loaded).toBe(true);
    await call('deck', { deck: 1, op: 'seek', position: 0.5 });
    await expect.poll(() => get('playposition')).toBeGreaterThan(0.45);
    const windowInfo = await call('mixWindow', { deck: 1, bars: 2 });
    expect(windowInfo.countdownUnavailable).toBe('paused');
    expect(windowInfo.targets.at(-1)).toMatchObject({ label: 'Track end', fadeFits: true, secondsUntil: null });
    expect((await call('mixWindow', { deck: 1, bars: 16 })).targets.at(-1).fadeFits).toBe(false);
    const motion = call('scratch', {
      deck: 1,
      op: 'custom',
      steps: [
        { rate: -1, ms: 1200 },
        { rate: 1, ms: 100 },
      ],
    });
    await expect.poll(() => get('scratch2')).toBe(-1);
    await expect.poll(() => get('playposition')).toBeLessThan(0.49);
    await call('scratch', { deck: 1, op: 'stop' });
    expect(await get('scratch2_enable')).toBe(0);
    expect((await motion).stopped).toBe(true);
    expect((await call('scratch', { deck: 1, op: 'chirp', slip: true })).durationMs).toBe(280);
    expect(await get('volume')).toBe(1);
    expect(await get('slip_enabled')).toBe(0);
    expect((await call('pads', { deck: 1, op: 'list', mode: 'roll' })).length).toBe(8);
    await call('pads', { deck: 1, op: 'press', mode: 'roll', pad: 3, holdMs: 120 });
    expect(await get('loop_enabled')).toBe(0);
    expect(
      (
        await call('fx', {
          op: 'set',
          deck: 1,
          route: true,
          effect: 'echo',
          enabled: true,
          mix: 0.25,
        })
      ).effect,
    ).toBe('echo');
    expect((await call('sampler', { op: 'grab', slot: 1, deck: 1 })).track_loaded).toBe(1);
    expect((await call('sampler', { op: 'trigger', slot: 1 })).play).toBe(1);
    expect((await call('stemMix', { op: 'solo', deck: 1, stem: 'vocals' })).error).toMatch(
      /No stems/,
    );
    await call('deck', { op: 'play', deck: 1 });
    expect((await call('deck', { deck: 1, op: 'load', trackId: ids[1] })).error).toMatch(
      /stopped deck/,
    );
    expect(await call('stemStatus')).toMatchObject({ remaining: 0, failed: [] });
    expect(await call('lists', { op: 'history' })).toBeInstanceOf(Array);
    expect((await call('autodj', { op: 'replace', trackIds: ids })).queue).toEqual(ids);
    const before = await call('status');
    expect((await call('mix', { op: 'transition', bars: 1, cue: 36, record: true })).error).toMatch(
      /Hotcue/,
    );
    expect(await call('status')).toMatchObject({
      crossfader: before.crossfader,
      recording: false,
      decks: [{ playing: true }, { playing: false }],
    });
    expect((await call('mix', { op: 'check', bars: 1 })).ready).toBe(true);
    expect((await call('mix', { op: 'transition', bars: 1 })).decks[1].playing).toBe(true);
  } finally {
    await close();
  }
});

test('desktop MCP starts off, moves ports, reports a conflict and shuts down', async () => {
  const { createServer } = await import('node:net');
  async function reserve() {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { port, close: () => server.close() };
  }
  const busy = await reserve();
  const { page, close, profile } = await launchApp(undefined, [], { MOCHAMIX_MCP_PORT: '' });
  let last = '';
  try {
    await page.locator('button[title="Preferences"]').click();
    await page.getByText('Agent (MCP)').click();
    const toggle = page.getByLabel('Enable MCP server');
    const input = page.getByRole('spinbutton');
    await expect(page.getByText('Server off')).toBeVisible();
    await input.fill(String(busy.port));
    await toggle.click();
    await expect(page.getByText(/already in use/)).toBeVisible();
    await expect(toggle).not.toBeChecked();
    for (let i = 0; i < 2; i++) {
      const free = await reserve();
      free.close();
      await input.fill(String(free.port));
      if (i === 0) await toggle.click();
      else await page.getByText('Apply port').click();
      const url = 'http://127.0.0.1:' + free.port + '/mcp';
      await expect(page.getByLabel('MCP URL')).toHaveValue(url);
      expect((await fetch(url)).status).toBe(405);
      if (last) await expect(fetch(last)).rejects.toThrow();
      last = url;
    }
    await toggle.click();
    await expect(page.getByText('Server off')).toBeVisible();
    await expect(fetch(last)).rejects.toThrow();
  } finally {
    busy.close();
    await close();
  }
  const again = await launchApp(profile, [], { MOCHAMIX_MCP_PORT: '' });
  try {
    const info = await again.page.evaluate(() => window.dj.mcpSettings!());
    expect(info).toMatchObject({ enabled: false, port: Number(new URL(last).port) });
  } finally {
    await again.close();
  }
});
