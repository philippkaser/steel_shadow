/**
 * The transport seam.
 *
 * This interface is the whole reason the WebRTC swap is real rather than
 * aspirational. Game code above it may only assume:
 *   - `Unreliable` can be dropped, reordered, and duplicated
 *   - `Reliable` arrives, in order
 *
 * `wsTransport` gets both for free from TCP. `webrtcTransport` maps
 * `Unreliable` onto a datagram channel with `maxRetransmits: 0, ordered: false`
 * and `Reliable` onto a second ordered channel. Because input carries
 * redundancy and snapshots carry delta baselines, nothing above this file
 * changes when that happens.
 */

export const Channel = {
  /** C_INPUT, S_SNAPSHOT — droppable, latest-wins. */
  Unreliable: 0,
  /** hello, events, inventory — ordered, guaranteed. */
  Reliable: 1,
} as const;
export type Channel = (typeof Channel)[keyof typeof Channel];

export const TransportState = {
  Idle: "idle",
  Connecting: "connecting",
  Open: "open",
  Closed: "closed",
  Failed: "failed",
} as const;
export type TransportState = (typeof TransportState)[keyof typeof TransportState];

export interface Transport {
  send(bytes: ArrayBufferView, channel: Channel): void;
  onMessage(cb: (bytes: DataView, channel: Channel) => void): void;
  onStateChange(cb: (s: TransportState) => void): void;
  close(): void;
  readonly rttMs: number;
  readonly state: TransportState;
}
