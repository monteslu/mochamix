import { test, expect } from '@playwright/test';
import { copyFileSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { launchApp, makeMusicFolder } from './app.js';

const fixture = process.env.CHEERION_FIXTURE;
test.skip(!fixture, 'Run with a synthetic Cheerion export');
test('preview, import, undo, restart, load two decks, blend and record', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'mocha-interchange-'));
  let app = await launchApp(profile);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await app.mcp(name, args);
    const value = JSON.parse(r.result?.content?.[0]?.text ?? 'null');
    expect(value?.error, JSON.stringify(r)).toBeUndefined();
    return value;
  };
  try {
    const dir = makeMusicFolder(profile, 1);
    const file = join(dir, 'Pulse.stem.mp4');
    const original = readFileSync(join(fixture!, 'Pulse.stem.mp4'));
    writeFileSync(file, original);
    writeFileSync(join(dir, 'Pulse.lrc'), '[00:01.00]Sidecar');
    await call('library', { op: 'addFolder', path: dir });
    const rows = () => app.page.evaluate(() => window.dj.libraryQuery({}));
    await expect
      .poll(async () => (await rows()).filter((t) => t.bpm > 0).length, { timeout: 30000 })
      .toBe(2);
    const tracks = await rows();
    const id = tracks.find((t) => t.title === 'Pulse')!.id;
    const other = tracks.find((t) => t.id !== id)!.id;
    const prep = (op: string, token?: string, source?: string) =>
      call('prepare', { op, trackId: id, token, source });
    app.page.setDefaultTimeout(8000);
    await app.page
      .locator('.library-table tbody tr', { hasText: 'Pulse' })
      .first()
      .click({ button: 'right' });
    await app.page.getByText('Info / edit tags…', { exact: false }).first().click();
    await app.page.getByText('Preview grid, cues and lyrics').click();
    await expect(app.page.locator('.prep-panel')).toContainText('Pad 2 · Drop');
    await app.page.locator('.track-info-modal button[aria-label=Close]').click();
    const preview = await prep('preview');
    expect(preview.sources).toEqual(['auto', 'lrc', 'kara']);
    expect(preview.add.map((c: { name: string }) => c.name)).toEqual(['Mix in', 'Drop']);
    expect(await app.page.evaluate((id) => window.dj.libraryGetCues(id), id)).toHaveLength(0);
    const selected = await prep('lyrics', preview.token, 'kara');
    const applied = await prep('apply', selected.token);
    expect(applied.add).toEqual([]);
    expect(applied.locked).toBe(true);
    await app.close();
    app = await launchApp(profile);
    const restored = await prep('preview');
    expect(restored.canUndo).toBe(true);
    expect(restored.selected).toBe('kara');
    const undone = await prep('undo', restored.token);
    expect(undone.add).toHaveLength(2);
    await prep('apply', undone.token);
    await call('deck', { op: 'load', deck: 1, trackId: other });
    await call('deck', { op: 'load', deck: 2, trackId: id });
    const control = async (key: string) =>
      (await call('control', { op: 'get', group: '[Channel2]', key })).value;
    await expect.poll(() => control('hotcue_2_enabled')).toBe(1);
    await expect.poll(() => control('track_samplerate')).toBeGreaterThan(0);
    const rate = await control('track_samplerate');
    expect(await control('bpm_lock')).toBe(1);
    expect((await control('beat_first_frame')) / rate).toBeCloseTo(1024 / 44100, 4);
    expect((await control('hotcue_2_position')) / rate).toBeCloseTo(8 + 1024 / 44100, 3);
    const lyrics = await app.page.evaluate((id) => window.dj.libraryLyrics(id), id);
    expect(lyrics?.lines[0]?.words?.[1]?.t).toBe(2.5);
    const solo = await call('stemMix', { deck: 2, op: 'solo', stem: 'vocals' });
    expect(solo).toMatchObject({ stem_gain_3: 1, stem_gain_0: 0 });
    const adjusted = await call('stemMix', { deck: 2, op: 'set', stem: 'vocals', pitch: 2, effect: 'echo', mix: 0.25 });
    expect(adjusted).toMatchObject({ stem_pitch_3: 2, stem_fx_stem: 3 });
    await call('stemMix', { deck: 2, op: 'set', stem: 'vocals', pitch: 0, effect: 'off' });
    await call('stemMix', { deck: 2, op: 'restore' });
    expect((await call('sampler', { slot: 1, op: 'grab', deck: 2, stem: 'vocals' })).track_loaded).toBe(1);
    await call('deck', { op: 'play', deck: 1 });
    await call('mix', { op: 'transition', from: 1, to: 2, cue: 1, bars: 2, record: true });
    const recording = await call('record', { op: 'stop' });
    expect(recording.file.startsWith(profile)).toBe(true);
    expect(readFileSync(file).equals(original)).toBe(true);
    copyFileSync(recording.file, join(fixture!, 'transition.wav'));
  } finally {
    await app.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
