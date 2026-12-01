import { describe, it, expect, afterEach } from 'vitest';
import { LinkPeer, encodeDiscovery, decodeDiscovery, encodePing, bpmToMicrosPerBeat, beatAtGhost } from './link.js';

const ALIVE = 1;

describe('Link wire format', () => {
  it('discovery message matches the Link layout byte for byte', () => {
    const node = Buffer.from('0102030405060708', 'hex');
    const msg = encodeDiscovery(ALIVE, node, {
      timeline: { microsPerBeat: 500000n, beatOrigin: 0n, timeOrigin: 0n },
      sessionId: node,
      startStop: { isPlaying: false, beats: 0n, timestamp: 0n },
      mep4: { ip: '10.0.0.2', port: 5000 },
    });
    // "_asdp_v\x01", type 1, ttl 5, group 0, node id
    expect(msg.subarray(0, 20).toString('hex')).toBe('5f617364705f7601' + '01' + '05' + '0000' + '0102030405060708');
    // first entry: 'tmln' size 24, then 500000 micros per beat
    expect(msg.subarray(20, 28).toString('hex')).toBe('746d6c6e' + '00000018');
    expect(msg.readBigInt64BE(28)).toBe(500000n);
    const d = decodeDiscovery(msg)!;
    expect(d.timeline!.microsPerBeat).toBe(500000n);
    expect(d.sessionId!.equals(node)).toBe(true);
    expect(d.mep4).toEqual({ ip: '10.0.0.2', port: 5000 });
    expect(d.startStop!.isPlaying).toBe(false);
  });
  it('ping is "_link_v\\x01", type 1, __ht entry', () => {
    const p = encodePing(1234n);
    expect(p.subarray(0, 9).toString('hex')).toBe('5f6c696e6b5f760101');
    expect(p.subarray(9, 17).toString('hex')).toBe('5f5f6874' + '00000008');
    expect(p.readBigInt64BE(17)).toBe(1234n);
  });
  it('beat math', () => {
    const tl = { microsPerBeat: bpmToMicrosPerBeat(120), beatOrigin: 4_000_000n, timeOrigin: 1_000_000n };
    expect(beatAtGhost(tl, 2_000_000n)).toBeCloseTo(6);
  });
});

describe('Link peers on loopback (private port, never the LAN session)', () => {
  const peers: LinkPeer[] = [];
  afterEach(() => {
    for (const p of peers) p.stop();
    peers.length = 0;
  });
  it('two peers find each other, join one session, share tempo and beat phase', async () => {
    const opts = { port: 20000 + Math.floor(Math.random() * 999), iface: '127.0.0.1' };
    const a = new LinkPeer(128, opts);
    peers.push(a);
    await a.start();
    // > 0.5 s later, so a's ghost clock is clearly ahead and a's session wins (inside
    // 0.5 s Link falls back to the lower session id, which is random)
    await new Promise((r) => setTimeout(r, 800));
    const b = new LinkPeer(90, opts);
    peers.push(b);
    await b.start();
    // measurement takes ~100 ping/pongs at 50 ms
    for (let i = 0; i < 80 && !a.sessionId.equals(b.sessionId); i++) await new Promise((r) => setTimeout(r, 100));
    expect(a.sessionId.equals(b.sessionId)).toBe(true);
    expect(a.numPeers()).toBe(1);
    expect(b.numPeers()).toBe(1);
    // the founder (a, ghost clock ahead) wins: b adopts 128
    expect(b.bpm).toBeCloseTo(128, 3);
    expect(Math.abs(a.beat() - b.beat())).toBeLessThan(0.02);
    // a tempo change on either side propagates
    b.setTempo(124);
    for (let i = 0; i < 20 && Math.abs(a.bpm - 124) > 0.01; i++) await new Promise((r) => setTimeout(r, 50));
    expect(a.bpm).toBeCloseTo(124, 3);
    expect(Math.abs(a.beat() - b.beat())).toBeLessThan(0.02);
  }, 15000);
});

/**
 * Interop with Ableton's own implementation: LINKHUT_BIN = a LinkHutSilent built from
 * github.com/Ableton/link with the discovery port changed to 20899 (so it never joins a
 * real session on the LAN). Skipped when not set.
 */
describe.skipIf(!process.env.LINKHUT_BIN)('Link interop with Ableton LinkHutSilent', () => {
  it('joins its session, matches tempo and phase, and tempo changes flow both ways', async () => {
    const { spawn } = await import('node:child_process');
    const hut = spawn(process.env.LINKHUT_BIN!, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    let last: { peers: number; tempo: number; beats: number; at: number } | null = null;
    let buf = '';
    hut.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split(/[\r\n]/);
      buf = lines.pop() ?? '';
      for (const l of lines) {
        const f = l.split('|').map((x) => x.trim());
        if (f.length >= 7 && (f[0] === 'yes' || f[0] === 'no') && !Number.isNaN(Number(f[5]))) {
          last = { peers: Number(f[1]), tempo: Number(f[5]), beats: Number(f[6]), at: performance.now() };
        }
      }
    });
    const peer = new LinkPeer(100, { port: 20899 });
    const wait = async (cond: () => boolean, ms: number) => {
      for (let t = 0; t < ms && !cond(); t += 50) await new Promise((r) => setTimeout(r, 50));
    };
    try {
      hut.stdin.write('a'); // enable Link
      await new Promise((r) => setTimeout(r, 1200)); // its session is older: it wins
      await peer.start();
      await wait(() => peer.numPeers() === 1 && last?.peers === 1, 8000);
      expect(peer.numPeers()).toBe(1);
      expect(last!.peers).toBe(1);
      expect(peer.bpm).toBeCloseTo(120, 2);
      // phase: LinkHut prints beats at quantum 4; compare mod 4 at the moment the line arrived
      await new Promise((r) => setTimeout(r, 300));
      const l = last!;
      const ours = peer.phase(4) - ((performance.now() - l.at) / 1000) * (peer.bpm / 60);
      const theirs = ((l.beats % 4) + 4) % 4;
      const d = Math.abs((((ours - theirs) % 4) + 6) % 4 - 2);
      expect(d).toBeLessThan(0.1);
      // our tempo change reaches Ableton's peer
      peer.setTempo(133);
      await wait(() => Math.abs((last?.tempo ?? 0) - 133) < 0.01, 3000);
      expect(last!.tempo).toBeCloseTo(133, 2);
      // and its change ('e' = +1 BPM) reaches ours
      hut.stdin.write('e');
      await wait(() => Math.abs(peer.bpm - 134) < 0.01, 3000);
      expect(peer.bpm).toBeCloseTo(134, 2);
    } finally {
      peer.stop();
      hut.stdin.write('q');
      hut.kill();
    }
  }, 30000);
});
