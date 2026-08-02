/**
 * Protocol layer: owns the transport, decodes server messages, and keeps the
 * delta-baseline history the snapshot format depends on.
 *
 * Everything above this file deals in game state, not bytes.
 */

import {
  BinaryReader,
  BinaryWriter,
  MAX_PACKET_BYTES,
  MsgId,
  PROTO_VERSION,
  SNAPSHOT_HISTORY_TICKS,
  applySnapshot,
  createDecodedSnapshot,
  readSnapshot,
  readWelcome,
  writeHello,
  writeInput,
  writePing,
  type DecodedSnapshot,
  type EntitySnapshot,
  type Welcome,
  type WireCommand,
} from "@steel/shared";
import { Channel, TransportState } from "./transport.ts";
import { WsTransport } from "./wsTransport.ts";

const PING_INTERVAL_MS = 1000;

export interface ConnectionCallbacks {
  onWelcome(w: Welcome): void;
  onSnapshot(decoded: DecodedSnapshot, absolute: ReadonlyMap<number, EntitySnapshot>): void;
  onReject(reason: number): void;
  onStateChange(state: TransportState): void;
}

const emptyBaseline = new Map<number, EntitySnapshot>();

export class Connection {
  private readonly transport: WsTransport;
  private readonly reader = new BinaryReader(new ArrayBuffer(0));
  private readonly writer = new BinaryWriter(MAX_PACKET_BYTES);
  private readonly decoded: DecodedSnapshot = createDecodedSnapshot();

  /** Absolute entity state per applied server tick — the delta baselines. */
  private readonly history = new Map<number, Map<number, EntitySnapshot>>();

  private lastPingAt = 0;

  /** Newest server tick applied. This is what we ack in every C_INPUT. */
  lastServerTick = 0;
  /** Newest client tick the server has told us it consumed. */
  ackedClientTick = 0;

  // Diagnostics for the net HUD.
  rttMs = 0;
  bytesIn = 0;
  snapshotsIn = 0;
  snapshotsDropped = 0;

  constructor(
    url: string,
    private readonly name: string,
    private readonly cb: ConnectionCallbacks,
    inputLossRate = 0,
  ) {
    this.transport = new WsTransport(url, inputLossRate);
    this.transport.onStateChange((s) => {
      if (s === TransportState.Open) this.sendHello();
      this.cb.onStateChange(s);
    });
    this.transport.onMessage((view) => this.handle(view));
  }

  get state(): TransportState {
    return this.transport.state;
  }

  connect(): void {
    this.transport.connect();
  }

  close(): void {
    this.transport.close();
  }

  private sendHello(): void {
    this.writer.reset();
    writeHello(this.writer, { protoVersion: PROTO_VERSION, token: this.name });
    this.transport.send(this.writer.slice(), Channel.Reliable);
  }

  /** One C_INPUT: the newest command plus the previous COMMAND_REDUNDANCY-1. */
  sendInput(clientTick: number, commands: WireCommand[]): void {
    this.writer.reset();
    writeInput(this.writer, {
      clientTick,
      lastServerTick: this.lastServerTick,
      commands,
    });
    this.transport.send(this.writer.slice(), Channel.Unreliable);
  }

  maybePing(nowMs: number): void {
    if (nowMs - this.lastPingAt < PING_INTERVAL_MS) return;
    this.lastPingAt = nowMs;
    this.writer.reset();
    writePing(this.writer, nowMs >>> 0);
    this.transport.send(this.writer.slice(), Channel.Reliable);
  }

  private handle(view: DataView): void {
    this.bytesIn += view.byteLength;
    this.reader.reset(view);
    const id = this.reader.u8();

    // Server→client ids are 0x80–0xFF. Anything below is a misrouted packet.
    if (id < 0x80) return;

    switch (id) {
      case MsgId.S_WELCOME: {
        const welcome = readWelcome(this.reader);
        this.history.clear();
        this.lastServerTick = 0;
        this.cb.onWelcome(welcome);
        return;
      }

      case MsgId.S_REJECT: {
        this.cb.onReject(this.reader.u8());
        return;
      }

      case MsgId.S_SNAPSHOT: {
        readSnapshot(this.reader, this.decoded);
        const tick = this.decoded.header.serverTick;

        // Unreliable means out-of-order and duplicate delivery are normal.
        // Latest wins; an older snapshot has nothing to add.
        if (tick <= this.lastServerTick) {
          this.snapshotsDropped++;
          return;
        }

        const baseline =
          this.decoded.header.baselineTick === 0
            ? emptyBaseline
            : this.history.get(this.decoded.header.baselineTick);

        if (baseline === undefined) {
          // The server built this delta against a tick we no longer hold. We
          // cannot reconstruct it; wait for the keyframe the next un-acked
          // round will produce.
          this.snapshotsDropped++;
          return;
        }

        const absolute = applySnapshot(baseline, this.decoded, new Map());
        this.history.set(tick, absolute);
        for (const t of this.history.keys()) {
          if (t < tick - SNAPSHOT_HISTORY_TICKS) this.history.delete(t);
        }

        this.lastServerTick = tick;
        this.ackedClientTick = this.decoded.header.ackedClientTick;
        this.snapshotsIn++;
        this.cb.onSnapshot(this.decoded, absolute);
        return;
      }

      case MsgId.S_PONG: {
        const sentAt = this.reader.u32();
        const rtt = (performance.now() >>> 0) - sentAt;
        // Exponential smoothing: a single spike should not move the displayed
        // number, but a sustained change should show up within a second.
        this.rttMs = this.rttMs === 0 ? rtt : this.rttMs * 0.8 + rtt * 0.2;
        this.transport.rttMs = this.rttMs;
        return;
      }

      default:
        return;
    }
  }
}
