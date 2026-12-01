/**
 * Ableton Link peer, implemented from the published Link source (github.com/Ableton/link,
 * GPL-2.0+, compatible with MochaMix's GPL-3.0+). Speaks the v1 wire protocol:
 *
 *  Discovery  UDP multicast 224.76.78.75:20808, header "_asdp_v\x01", then
 *             messageType(u8: 1 alive, 2 response, 3 byebye) ttl(u8) groupId(u16) nodeId(8),
 *             then payload entries: key(u32 fourcc) size(u32) value, all big-endian:
 *               'tmln' tempo(i64 micros/beat) beatOrigin(i64 microbeats) timeOrigin(i64 µs ghost)
 *               'sess' sessionId(8)
 *               'stst' isPlaying(u8) beats(i64 microbeats) timestamp(i64 µs ghost)
 *               'mep4' ipv4(4) port(u16): where to send measurement pings
 *  Measurement unicast "_link_v\x01", type(u8: 1 ping, 2 pong); a ping carries
 *             '__ht' host time [+ '_pgt' prev ghost time]; the pong carries 'sess' + '__gt'
 *             ghost time, followed by the ping's payload echoed. The ghost offset is the
 *             median of the collected (ghost - host) samples; a session whose ghost clock
 *             is ahead by > 0.5 s wins (else the lower session id), as in Sessions.hpp.
 *
 * Ghost time = host time (µs) + intercept (slope 1). A new node founds its own session
 * with ghost time 0 = now. Timelines from peers in our session are adopted as they change
 * (any peer can change the tempo). Port/group are overridable so tests never touch a
 * real Link session on the LAN.
 */

import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';

export const LINK_GROUP = '224.76.78.75';
export const LINK_PORT = 20808;
const DISC_HDR = Buffer.from([0x5f, 0x61, 0x73, 0x64, 0x70, 0x5f, 0x76, 0x01]); // _asdp_v1
const LINK_HDR = Buffer.from([0x5f, 0x6c, 0x69, 0x6e, 0x6b, 0x5f, 0x76, 0x01]); // _link_v1
const ALIVE = 1;
const RESPONSE = 2;
const BYEBYE = 3;
const PING = 1;
const PONG = 2;
const TTL = 5;
const fourcc = (s: string) => s.charCodeAt(0) * 2 ** 24 + (s.charCodeAt(1) << 16) + (s.charCodeAt(2) << 8) + s.charCodeAt(3);
const K = { tmln: fourcc('tmln'), sess: fourcc('sess'), stst: fourcc('stst'), mep4: fourcc('mep4'), ht: fourcc('__ht'), gt: fourcc('__gt'), pgt: fourcc('_pgt') };

export interface Timeline {
  /** microseconds per beat */
  microsPerBeat: bigint;
  /** beat at timeOrigin, in microbeats */
  beatOrigin: bigint;
  /** ghost time (µs) of beatOrigin */
  timeOrigin: bigint;
}

export interface StartStop {
  isPlaying: boolean;
  beats: bigint;
  timestamp: bigint;
}

// ── encoding (pure, exported for tests) ────────────────────────────────────────

function entry(key: number, value: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(key, 0);
  h.writeUInt32BE(value.length, 4);
  return Buffer.concat([h, value]);
}
function i64(...vs: bigint[]): Buffer {
  const b = Buffer.alloc(8 * vs.length);
  vs.forEach((v, i) => b.writeBigInt64BE(v, i * 8));
  return b;
}

export function encodeDiscovery(type: number, nodeId: Buffer, state: { timeline: Timeline; sessionId: Buffer; startStop: StartStop; mep4?: { ip: string; port: number } }): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt8(type, 0);
  head.writeUInt8(type === BYEBYE ? 0 : TTL, 1);
  head.writeUInt16BE(0, 2);
  if (type === BYEBYE) return Buffer.concat([DISC_HDR, head, nodeId]);
  const t = state.timeline;
  const ss = state.startStop;
  const parts = [
    entry(K.tmln, i64(t.microsPerBeat, t.beatOrigin, t.timeOrigin)),
    entry(K.sess, state.sessionId),
    entry(K.stst, Buffer.concat([Buffer.from([ss.isPlaying ? 1 : 0]), i64(ss.beats, ss.timestamp)])),
  ];
  if (state.mep4) {
    const ep = Buffer.alloc(6);
    state.mep4.ip.split('.').forEach((o, i) => ep.writeUInt8(Number(o), i));
    ep.writeUInt16BE(state.mep4.port, 4);
    parts.push(entry(K.mep4, ep));
  }
  return Buffer.concat([DISC_HDR, head, nodeId, ...parts]);
}

export interface PeerMessage {
  type: number;
  nodeId: Buffer;
  timeline?: Timeline;
  sessionId?: Buffer;
  startStop?: StartStop;
  mep4?: { ip: string; port: number };
}

function entries(buf: Buffer, off: number, each: (key: number, v: Buffer) => void): void {
  while (off + 8 <= buf.length) {
    const key = buf.readUInt32BE(off);
    const size = buf.readUInt32BE(off + 4);
    if (off + 8 + size > buf.length) break;
    each(key, buf.subarray(off + 8, off + 8 + size));
    off += 8 + size;
  }
}

export function decodeDiscovery(buf: Buffer): PeerMessage | null {
  if (buf.length < 20 || !buf.subarray(0, 8).equals(DISC_HDR)) return null;
  const msg: PeerMessage = { type: buf.readUInt8(8), nodeId: Buffer.from(buf.subarray(12, 20)) };
  entries(buf, 20, (k, v) => {
    if (k === K.tmln && v.length >= 24) msg.timeline = { microsPerBeat: v.readBigInt64BE(0), beatOrigin: v.readBigInt64BE(8), timeOrigin: v.readBigInt64BE(16) };
    else if (k === K.sess && v.length >= 8) msg.sessionId = Buffer.from(v.subarray(0, 8));
    else if (k === K.stst && v.length >= 17) msg.startStop = { isPlaying: v.readUInt8(0) === 1, beats: v.readBigInt64BE(1), timestamp: v.readBigInt64BE(9) };
    else if (k === K.mep4 && v.length >= 6) msg.mep4 = { ip: [...v.subarray(0, 4)].join('.'), port: v.readUInt16BE(4) };
  });
  return msg;
}

export function encodePing(hostTime: bigint, prevGhost?: bigint): Buffer {
  const parts = [entry(K.ht, i64(hostTime))];
  if (prevGhost != null) parts.push(entry(K.pgt, i64(prevGhost)));
  return Buffer.concat([LINK_HDR, Buffer.from([PING]), ...parts]);
}

// ── beat math (pure) ─────────────────────────────────────────────────────────────

export function bpmToMicrosPerBeat(bpm: number): bigint {
  return BigInt(Math.round(60e6 / bpm));
}
export function microsPerBeatToBpm(m: bigint): number {
  return 60e6 / Number(m);
}
/** Beat (float) at ghost time `g` on a timeline. */
export function beatAtGhost(tl: Timeline, g: bigint): number {
  return Number(tl.beatOrigin) / 1e6 + Number(g - tl.timeOrigin) / Number(tl.microsPerBeat);
}

// ── the peer ─────────────────────────────────────────────────────────────────────

const nowMicros = () => BigInt(Math.round(performance.timeOrigin * 1000 + performance.now() * 1000));
const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

interface Peer {
  sessionId: Buffer;
  timeline: Timeline;
  startStop?: StartStop;
  mep4?: { ip: string; port: number };
  lastSeen: number;
}

export interface LinkOptions {
  group?: string;
  port?: number;
  /** IPv4 of the interface to use (default: the first non-internal one). */
  iface?: string;
  clock?: () => bigint;
}

export class LinkPeer {
  readonly nodeId = randomBytes(8);
  sessionId = Buffer.from(this.nodeId);
  intercept: bigint;
  timeline: Timeline;
  startStop: StartStop = { isPlaying: false, beats: 0n, timestamp: 0n };
  readonly peers = new Map<string, Peer>();
  private disc: dgram.Socket | null = null;
  private meas: dgram.Socket | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private measuring = new Map<string, { data: number[]; sessionId: Buffer; resolve: () => void }>();
  private readonly group: string;
  private readonly port: number;
  private readonly iface: string;
  private readonly clock: () => bigint;
  private listeners = new Set<() => void>();

  constructor(bpm = 120, opts: LinkOptions = {}) {
    this.group = opts.group ?? LINK_GROUP;
    this.port = opts.port ?? LINK_PORT;
    this.clock = opts.clock ?? nowMicros;
    this.iface = opts.iface ?? firstIpv4();
    this.intercept = -this.clock(); // ghost time 0 = now (initXForm)
    this.timeline = { microsPerBeat: bpmToMicrosPerBeat(bpm), beatOrigin: 0n, timeOrigin: 0n };
  }

  ghostNow(): bigint {
    return this.clock() + this.intercept;
  }
  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private changed(): void {
    for (const l of this.listeners) l();
  }

  get bpm(): number {
    return microsPerBeatToBpm(this.timeline.microsPerBeat);
  }
  beat(): number {
    return beatAtGhost(this.timeline, this.ghostNow());
  }
  /** Peers in our session. */
  numPeers(): number {
    let n = 0;
    for (const p of this.peers.values()) if (p.sessionId.equals(this.sessionId)) n++;
    return n;
  }

  /** Session phase in [0, quantum): the beat value mod the quantum (Link's phaseAtTime). */
  phase(quantum = 4): number {
    const b = this.beat();
    return ((b % quantum) + quantum) % quantum;
  }

  /**
   * Change the session tempo, pivoting on the current beat so nothing jumps
   * (updateSessionTimelineFromClient): the new beatOrigin must be strictly greater than
   * the old one, because peers only adopt a timeline whose beatOrigin is larger.
   */
  setTempo(bpm: number): void {
    const g = this.ghostNow();
    const clamped = Math.min(999, Math.max(20, bpm));
    const mpb = bpmToMicrosPerBeat(clamped);
    const bNow = BigInt(Math.round(beatAtGhost(this.timeline, g) * 1e6));
    const origin = bNow > this.timeline.beatOrigin ? bNow : this.timeline.beatOrigin + 1n;
    this.timeline = { microsPerBeat: mpb, beatOrigin: origin, timeOrigin: g + ((origin - bNow) * mpb) / 1_000_000n };
    this.broadcast(ALIVE);
    this.changed();
  }

  setPlaying(isPlaying: boolean): void {
    const g = this.ghostNow();
    this.startStop = { isPlaying, beats: BigInt(Math.round(beatAtGhost(this.timeline, g) * 1e6)), timestamp: g };
    this.broadcast(ALIVE);
  }

  async start(): Promise<void> {
    this.meas = dgram.createSocket('udp4');
    this.meas.on('message', (m, r) => this.onMeasurement(m, r));
    await new Promise<void>((ok) => this.meas!.bind(0, this.iface, () => ok()));
    this.disc = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.disc.on('message', (m, r) => this.onDiscovery(m, r));
    await new Promise<void>((ok) => this.disc!.bind(this.port, () => ok()));
    this.disc.addMembership(this.group, this.iface);
    this.disc.setMulticastInterface(this.iface);
    this.disc.setMulticastLoopback(true);
    this.disc.setMulticastTTL(this.iface.startsWith('127.') ? 0 : 1);
    this.broadcast(ALIVE);
    // Link sends alive every ttl/ttlRatio seconds (5 / 20 = 250 ms) and prunes stale peers.
    this.timer = setInterval(() => {
      this.broadcast(ALIVE);
      const now = Date.now();
      for (const [k, p] of this.peers) {
        if (now - p.lastSeen > TTL * 1000) {
          this.peers.delete(k);
          this.changed();
        }
      }
    }, 250);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.broadcast(BYEBYE);
    this.disc?.close();
    this.meas?.close();
    this.disc = null;
    this.meas = null;
    this.peers.clear();
  }

  private broadcast(type: number, to?: { address: string; port: number }): void {
    if (!this.disc) return;
    const mep = this.meas?.address();
    const msg = encodeDiscovery(type, this.nodeId, {
      timeline: this.timeline,
      sessionId: this.sessionId,
      startStop: this.startStop,
      mep4: mep ? { ip: this.iface, port: mep.port } : undefined,
    });
    this.disc.send(msg, to?.port ?? this.port, to?.address ?? this.group);
  }

  private onDiscovery(buf: Buffer, from: dgram.RemoteInfo): void {
    const m = decodeDiscovery(buf);
    if (!m || m.nodeId.equals(this.nodeId)) return;
    const key = m.nodeId.toString('hex');
    if (m.type === BYEBYE) {
      this.peers.delete(key);
      this.changed();
      return;
    }
    if (!m.timeline || !m.sessionId) return;
    if (m.type === ALIVE) this.broadcast(RESPONSE, { address: from.address, port: from.port });
    const known = this.peers.get(key);
    this.peers.set(key, { sessionId: m.sessionId, timeline: m.timeline, startStop: m.startStop, mep4: m.mep4, lastSeen: Date.now() });
    if (m.sessionId.equals(this.sessionId)) {
      // a peer in our session changed the timeline: adopt it when it is newer (larger
      // beatOrigin, Sessions.hpp); start/stop when its timestamp is newer
      if (m.timeline.beatOrigin > this.timeline.beatOrigin) {
        this.timeline = m.timeline;
        this.changed();
      }
      if (m.startStop && m.startStop.timestamp > this.startStop.timestamp) {
        this.startStop = m.startStop;
        this.changed();
      }
      if (!known) this.changed();
    } else if (m.mep4 && !this.measuring.has(m.sessionId.toString('hex'))) {
      void this.measureAndMaybeJoin(m.sessionId, m.mep4, m.timeline);
    }
  }

  /** Ping a peer of another session until ~100 samples; join if its ghost clock is ahead. */
  private measureAndMaybeJoin(sessionId: Buffer, ep: { ip: string; port: number }, theirTimeline: Timeline): Promise<void> {
    const sk = sessionId.toString('hex');
    return new Promise<void>((resolve) => {
      const state = { data: [] as number[], sessionId, resolve };
      this.measuring.set(sk, state);
      const send = () => this.meas?.send(encodePing(this.clock()), ep.port, ep.ip);
      send();
      const t = setInterval(() => {
        if (state.data.length > 100 || !this.meas) {
          clearInterval(t);
          this.measuring.delete(sk);
          if (state.data.length > 100) this.considerJoin(sessionId, BigInt(Math.round(median(state.data))), theirTimeline);
          resolve();
        } else send();
      }, 50);
    });
  }

  private considerJoin(sessionId: Buffer, theirIntercept: bigint, theirTimeline: Timeline): void {
    const host = this.clock();
    const diff = host + theirIntercept - (host + this.intercept);
    const EPS = 500_000n;
    const theyWin = diff > EPS || ((diff < 0n ? -diff : diff) < EPS && Buffer.compare(sessionId, this.sessionId) < 0);
    if (!theyWin) return;
    this.sessionId = Buffer.from(sessionId);
    this.intercept = theirIntercept;
    // the session's timeline: the most recent one we've seen from its members
    let tl = theirTimeline;
    for (const p of this.peers.values()) if (p.sessionId.equals(sessionId)) tl = p.timeline;
    this.timeline = tl;
    this.broadcast(ALIVE);
    this.changed();
  }

  private onMeasurement(buf: Buffer, from: dgram.RemoteInfo): void {
    if (buf.length < 9 || !buf.subarray(0, 8).equals(LINK_HDR)) return;
    const type = buf.readUInt8(8);
    if (type === PING) {
      // pong: our session + our ghost time, then the ping's payload echoed back
      const pong = Buffer.concat([LINK_HDR, Buffer.from([PONG]), entry(K.sess, this.sessionId), entry(K.gt, i64(this.ghostNow())), buf.subarray(9)]);
      this.meas?.send(pong, from.port, from.address);
      return;
    }
    if (type !== PONG) return;
    let sess: Buffer | undefined;
    let ghost = 0n;
    let prevGhost = 0n;
    let prevHost = 0n;
    entries(buf, 9, (k, v) => {
      if (k === K.sess) sess = Buffer.from(v.subarray(0, 8));
      else if (k === K.gt) ghost = v.readBigInt64BE(0);
      else if (k === K.pgt) prevGhost = v.readBigInt64BE(0);
      else if (k === K.ht) prevHost = v.readBigInt64BE(0);
    });
    if (!sess) return;
    const st = this.measuring.get(sess.toString('hex'));
    if (!st) return;
    const host = this.clock();
    // the same two estimates Measurement.hpp collects
    if (ghost && prevHost) {
      st.data.push(Number(ghost) - Number(host + prevHost) / 2);
      if (prevGhost) st.data.push(Number(ghost + prevGhost) / 2 - Number(prevHost));
    }
    this.meas?.send(encodePing(host, ghost), from.port, from.address);
  }
}

function firstIpv4(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}
