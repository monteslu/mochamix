import type { Lyrics } from './lyrics.js';

export type Source = Lyrics['source'] | 'auto' | 'saved';
export interface Request {
  op: 'preview' | 'apply' | 'undo' | 'lyrics';
  token?: string;
  source?: Source;
}
export interface Grid {
  bpm: number;
  firstDownbeat: number;
  sections?: { at: number; label: string }[];
  cues: { name: string; sec: number }[];
}
export interface Preview {
  token: string;
  file: string;
  currentBpm: number;
  locked: boolean;
  grid?: Grid;
  add: { slot: number; name: string; sec: number }[];
  changeGrid: boolean;
  canUndo: boolean;
  sources: Source[];
  selected: Source;
  effective?: Lyrics['source'];
  warnings: string[];
}
