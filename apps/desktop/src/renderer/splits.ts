/** Recorder output is canonical 16-bit PCM. Keep the whole recording as a safety copy. */
export function splitPcm(wav: ArrayBuffer, starts: number[]) {
  const header = new DataView(wav),
    stride = header.getUint16(32, true),
    sr = header.getUint32(24, true);
  if (
    header.getUint16(34, true) !== 16 ||
    header.getUint32(40, true) !== wav.byteLength - 44 ||
    !stride ||
    !sr
  )
    throw Error('Expected PCM16 recording');
  const frames = (wav.byteLength - 44) / stride;
  const points = [0];
  for (const t of starts) {
    const n = Math.round(t * sr);
    if (n - points.at(-1)! >= sr && n < frames) points.push(n);
  }
  return points.map((start, i) => {
    const size = ((points[i + 1] ?? frames) - start) * stride,
      b = new ArrayBuffer(44 + size);
    const bytes = new Uint8Array(b);
    bytes.set(new Uint8Array(wav, 0, 44));
    bytes.set(new Uint8Array(wav, 44 + start * stride, size), 44);
    const v = new DataView(b);
    v.setUint32(4, 36 + size, true);
    v.setUint32(40, size, true);
    return b;
  });
}
