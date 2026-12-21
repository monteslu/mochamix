import { lineAt, type Lyrics } from '../shared/lyrics.js';

export function sing(ctx: CanvasRenderingContext2D, lyrics: Lyrics, seconds: number) {
  const at = lineAt(lyrics.lines, seconds),
    line = lyrics.lines[at],
    next = lyrics.lines[at + 1];
  const text = line && seconds < (line.e ?? Infinity) ? line.text : '';
  if (!text && !next) return;
  ctx.save();
  ctx.fillStyle = 'rgba(5,9,22,.82)';
  ctx.beginPath();
  ctx.roundRect(42, 460, 1196, 179, 20);
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.font = 'bold 56px system-ui';
  ctx.fillStyle = '#f4f7ff';
  ctx.fillText(text, 640, 544, 1140);
  if (line?.words?.length && text) {
    const width = Math.min(1140, ctx.measureText(text).width);
    const sung = line.words
      .filter((w) => w.t <= seconds)
      .map((w) => w.text)
      .join(' ');
    const fraction = ctx.measureText(sung).width / Math.max(1, ctx.measureText(text).width);
    ctx.save();
    ctx.beginPath();
    ctx.rect(640 - width / 2, 474, width * fraction, 88);
    ctx.clip();
    ctx.fillStyle = '#ffbd51';
    ctx.fillText(text, 640, 544, 1140);
    ctx.restore();
  }
  ctx.font = '34px system-ui';
  ctx.fillStyle = '#9be8df';
  ctx.fillText(next?.text ?? '', 640, 605, 1120);
  ctx.restore();
}
