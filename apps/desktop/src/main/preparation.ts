import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type { LibraryDb } from '@dj/db';
import type { Preview, Request, Source } from '../shared/preparation.js';
import type { Lyrics } from '../shared/lyrics.js';
import { inspect, fingerprint } from './embedded.js';

type State = { bpm: number; first: number; locked: number };
type History = {
  importedGrid: boolean;
  before: State;
  after: State;
  added: Preview['add'];
  path: string;
  rate: number;
  file: string;
};
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class Preparation {
  constructor(private readonly db: LibraryDb) {}

  private paths(id: number) {
    const row = this.db.getTrack(id);
    if (!row) throw Error('Unknown library track');
    return { path: row.stemPath || row.location, original: row.location };
  }

  private saved(id: number): Lyrics | null {
    const saved = this.db.getSetting('savedLyrics:' + id);
    // Old explicit entries without cache provenance remain selectable.
    const old = !this.db.getSetting('lyricsStamp:' + id) && this.db.getLyrics(id);
    return saved ? JSON.parse(saved) : old ? JSON.parse(old) : null;
  }

  private choice(id: number): Source {
    return (
      (this.db.getSetting('lyricsChoice:' + id) as Source | null) ??
      (this.saved(id) ? 'saved' : 'auto')
    );
  }

  setLyrics(id: number, lyrics: Lyrics | null) {
    this.db.setSetting('savedLyrics:' + id, lyrics ? JSON.stringify(lyrics) : '');
    this.db.setSetting('lyricsChoice:' + id, lyrics ? 'saved' : 'auto');
    this.db.setSetting('lyricsStamp:' + id, '');
    this.db.setLyrics(id, lyrics ? JSON.stringify(lyrics) : '');
  }

  async lyrics(id: number): Promise<Lyrics | null> {
    const { path, original } = this.paths(id);
    const choice = this.choice(id);
    if (choice === 'saved') return this.saved(id);
    const stamp = digest([1, choice, await fingerprint(path, original)]);
    if (stamp === this.db.getSetting('lyricsStamp:' + id)) {
      const json = this.db.getLyrics(id);
      return json ? JSON.parse(json) : null;
    }
    const { sources } = await inspect(path, original);
    if (choice !== this.choice(id)) return this.lyrics(id);
    const lyrics = sources.find((s) => choice === 'auto' || choice === s.source) ?? null;
    this.db.setLyrics(id, lyrics ? JSON.stringify(lyrics) : '');
    this.db.setSetting('lyricsStamp:' + id, stamp);
    return lyrics;
  }

  deckFlags(id: number) {
    const state = this.state(id);
    const history: History | null = JSON.parse(this.db.getSetting('preparation:' + id) || 'null');
    return {
      bpmLocked: !!state.locked,
      constantGrid: !!history?.importedGrid && digest(history.after) === digest(state),
    };
  }

  private state(id: number) {
    return this.db.raw
      .prepare(
        'SELECT bpm, first_beat_frame AS first, bpm_locked AS locked FROM library WHERE id=?',
      )
      .get(id) as State;
  }

  async run(id: number, rate: number, request: Request): Promise<Preview> {
    if (!Number.isInteger(rate) || rate < 8000 || rate > 384000)
      throw Error('Start audio before preparing tracks');
    const { path, original } = this.paths(id);
    const file = await fingerprint(path, original);
    const { grid, sources, warnings } = await inspect(path, original);
    if (
      path !== this.paths(id).path ||
      original !== this.paths(id).original ||
      file !== (await fingerprint(path, original))
    )
      throw Error('File changed. Preview again.');
    const state = this.state(id);
    const cues = this.db.getCues(id);
    const key = 'preparation:' + id;
    const history: History | null = JSON.parse(this.db.getSetting(key) || 'null');
    const saved = this.saved(id);
    const selected = this.choice(id);
    const choices: Source[] = ['auto', ...sources.map((s) => s.source)];
    if (saved) choices.push('saved');
    const token = digest([id, rate, file, grid, state, cues, history, selected, choices]);
    const add: Preview['add'] = [];
    const used = new Set(cues.map((c) => c.hotcue));
    for (const cue of grid?.cues ?? []) {
      const matches = (sec: number) => Math.abs(sec - cue.sec) < 0.002;
      if (
        cues.some((c) => c.hotcue >= 0 && matches(c.position / rate)) ||
        add.some((c) => matches(c.sec))
      )
        continue;
      let slot = 0;
      while (used.has(slot)) slot++;
      if (slot >= 36) {
        warnings.push('No free slot for ' + cue.name);
        continue;
      }
      used.add(slot);
      add.push({ slot: slot + 1, ...cue });
    }
    const changeGrid = !!grid && !state.locked;
    const canUndo =
      !!history &&
      history.path === path &&
      digest(history.after) === digest(state) &&
      history.added.every((a) =>
        cues.some(
          (c) =>
            c.hotcue === a.slot - 1 &&
            c.type === 1 &&
            c.label === a.name &&
            c.position === Math.round(a.sec * history.rate) &&
            !c.color &&
            !c.length,
        ),
      );
    if (request.op === 'preview')
      return {
        token,
        file: basename(path),
        currentBpm: state.bpm,
        locked: !!state.locked,
        grid,
        add,
        changeGrid,
        canUndo,
        sources: choices,
        selected,
        warnings,
        effective:
          selected === 'saved'
            ? saved?.source
            : sources.find((s) => selected === 'auto' || selected === s.source)?.source,
      };
    if (request.token !== token) throw Error('Preparation changed. Preview again.');
    const db = this.db;
    db.raw.transaction(() => {
      if (request.op === 'lyrics') {
        if (!request.source || !choices.includes(request.source)) throw Error('Unavailable lyrics');
        if (saved) db.setSetting('savedLyrics:' + id, JSON.stringify(saved));
        const lyrics =
          request.source === 'saved'
            ? saved
            : sources.find((s) => request.source === 'auto' || request.source === s.source);
        db.setSetting('lyricsChoice:' + id, request.source);
        db.setLyrics(id, lyrics ? JSON.stringify(lyrics) : '');
        db.setSetting('lyricsStamp:' + id, digest([1, request.source, file]));
      } else if (request.op === 'apply' && grid && (changeGrid || add.length)) {
        if (changeGrid)
          db.raw
            .prepare('UPDATE library SET bpm=?, first_beat_frame=?, bpm_locked=1 WHERE id=?')
            .run(grid.bpm, Math.round(grid.firstDownbeat * rate), id);
        for (const cue of add)
          db.raw
            .prepare(
              'INSERT INTO cues(track_id,type,position,length,hotcue,label,color) VALUES(?,1,?,0,?,?,NULL)',
            )
            .run(id, Math.round(cue.sec * rate), cue.slot - 1, cue.name);
        db.setSetting(
          key,
          JSON.stringify({
            importedGrid: changeGrid,
            before: state,
            after: this.state(id),
            added: add,
            path,
            rate,
            file,
          } satisfies History),
        );
      } else if (request.op === 'undo') {
        if (!history || !canUndo) throw Error('Cannot undo after edits');
        for (const cue of history.added)
          db.raw.prepare('DELETE FROM cues WHERE track_id=? AND hotcue=?').run(id, cue.slot - 1);
        db.raw
          .prepare('UPDATE library SET bpm=?, first_beat_frame=?, bpm_locked=? WHERE id=?')
          .run(history.before.bpm, history.before.first, history.before.locked, id);
        db.setSetting(key, '');
      }
    })();
    return this.run(id, rate, { op: 'preview' });
  }
}
