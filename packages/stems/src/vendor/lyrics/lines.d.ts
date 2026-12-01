import type { Word, Line } from './index.js';
export function cullOutroThanks(words: Word[]): Word[];
export function groupWordsIntoLines(words: Word[], opts?: { duration?: number }): Line[] & { dropped?: unknown[] };
