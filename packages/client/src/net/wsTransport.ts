import { Rng } from "@steel/shared";
import { Channel, TransportState, type Transport } from "./transport.ts";

/**
 * WebSocket transport.
 *
 * Both channels ride one socket — TCP gives reliability and ordering whether we
 * want them or not. `channel` is still threaded through so the call sites are
 * already correct when the WebRTC transport lands and the distinction becomes
 * real.
 *
 * Outbound loss injection lives on the server (see server-raid/net/snapshot.ts);
 * this side additionally drops a fraction of outgoing input packets in dev, so
 * both directions are exercised.
 */
export class WsTransport implements Transport {
  private ws: WebSocket | null = null;
  private messageCb: ((bytes: DataView, channel: Channel) => void) | null = null;
  private stateCb: ((s: TransportState) => void) | null = null;
  private _state: TransportState = TransportState.Idle;

  /** Smoothed round-trip time, fed by the connection layer's ping/pong. */
  rttMs = 0;

  /** Seeded, so a run that reproduces a bug drops the same packets. */
  private readonly lossRng = new Rng(0x5ee1);

  constructor(
    private readonly url: string,
    private readonly inputLossRate = 0,
  ) {}

  get state(): TransportState {
    return this._state;
  }

  private setState(s: TransportState): void {
    this._state = s;
    this.stateCb?.(s);
  }

  connect(): void {
    this.setState(TransportState.Connecting);
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => this.setState(TransportState.Open);
    ws.onclose = () => this.setState(TransportState.Closed);
    ws.onerror = () => this.setState(TransportState.Failed);
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") return; // never JSON in the hot path
      this.messageCb?.(new DataView(ev.data as ArrayBuffer), Channel.Reliable);
    };
  }

  send(bytes: ArrayBufferView, channel: Channel): void {
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return;
    if (channel === Channel.Unreliable && this.inputLossRate > 0) {
      // Deliberate: makes "the server may never see this packet" a routine
      // case in dev rather than a surprise at the WebRTC swap.
      if (this.lossRng.float() < this.inputLossRate) return;
    }
    ws.send(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    );
  }

  onMessage(cb: (bytes: DataView, channel: Channel) => void): void {
    this.messageCb = cb;
  }

  onStateChange(cb: (s: TransportState) => void): void {
    this.stateCb = cb;
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}
