// Sender side. One SenderPeer per receiver: each has its own RTCPeerConnection and DataChannel.
// The file bytes go straight to the receiver; the signaling server only relays SDP/ICE.

import { Signaling, type ServerMsg } from "./signaling";
import {
  CHUNK_SIZE,
  LOW_WATER,
  MAX_BUFFERED,
  WINDOW_BYTES,
  errText,
  type ControlMsg,
  type SignalData,
} from "./protocol";
import type { OutFile } from "./files";

export type PeerState = "connecting" | "sending" | "sent" | "failed" | "cancelled" | "closed";

export class SenderPeer {
  state: PeerState = "connecting";
  error = "";
  /** Bytes pushed into the DataChannel. */
  sentBytes = 0;
  /** Bytes the receiver has confirmed written to disk. */
  private ackedBytes = 0;
  private pc: RTCPeerConnection;
  private dc: RTCDataChannel;
  private remoteSet = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  private waiters: Array<() => void> = [];

  constructor(
    readonly peerId: string,
    private sig: Signaling,
    iceServers: RTCIceServer[],
    private files: OutFile[],
    private totalBytes: number,
  ) {
    this.pc = new RTCPeerConnection({ iceServers });
    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.sig.send({ type: "signal", to: peerId, data: { kind: "ice", candidate: e.candidate.toJSON() } });
      }
    };
    this.pc.onconnectionstatechange = () => {
      const s = this.pc.connectionState;
      if (s === "failed" || s === "closed") this.stop("failed", "connection lost");
    };

    this.dc = this.pc.createDataChannel("throw", { ordered: true });
    this.dc.binaryType = "arraybuffer";
    this.dc.bufferedAmountLowThreshold = LOW_WATER;
    this.dc.onbufferedamountlow = () => this.wake();
    this.dc.onmessage = (e) => this.onControl(e.data);
    this.dc.onopen = () => {
      if (this.state === "connecting") {
        this.state = "sending";
        void this.run();
      }
    };
    this.dc.onclose = () => this.stop("failed", "connection closed");
  }

  /** Creates and sends the SDP offer. */
  async offer(): Promise<void> {
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.sig.send({ type: "signal", to: this.peerId, data: { kind: "offer", sdp: offer.sdp } });
    } catch (e) {
      this.stop("failed", errText(e));
    }
  }

  async handleSignal(data: SignalData): Promise<void> {
    try {
      if (data.kind === "answer") {
        await this.pc.setRemoteDescription({ type: "answer", sdp: data.sdp ?? "" });
        this.remoteSet = true;
        for (const c of this.pendingIce.splice(0)) {
          await this.pc.addIceCandidate(c).catch(() => undefined);
        }
      } else if (data.kind === "ice" && data.candidate) {
        if (this.remoteSet) await this.pc.addIceCandidate(data.candidate).catch(() => undefined);
        else this.pendingIce.push(data.candidate);
      }
    } catch (e) {
      this.stop("failed", errText(e));
    }
  }

  /** The receiver chose to cancel. */
  cancel(): void {
    this.stop("cancelled");
  }

  /** Called when the room ends or the receiver leaves. Keeps the final state if already complete. */
  close(): void {
    this.stop("closed");
    this.pc.close();
  }

  private async run(): Promise<void> {
    try {
      this.send({
        type: "manifest",
        total: this.totalBytes,
        files: this.files.map(({ file, path }) => ({
          path,
          size: file.size,
          type: file.type,
          lastModified: file.lastModified,
        })),
      });

      for (let i = 0; i < this.files.length; i++) {
        const { file, path } = this.files[i];
        this.send({ type: "start", index: i, path, size: file.size });
        for (let off = 0; off < file.size; off += CHUNK_SIZE) {
          await this.waitWindow();
          const buf = await file.slice(off, Math.min(off + CHUNK_SIZE, file.size)).arrayBuffer();
          this.assertOpen();
          this.dc.send(buf);
          this.sentBytes += buf.byteLength;
        }
        this.send({ type: "file_done", index: i });
      }
      this.send({ type: "transfer_done" });

      // Complete only when the receiver has written everything.
      while (this.ackedBytes < this.sentBytes) {
        this.assertOpen();
        await this.waitEvent();
      }
      if (this.state === "sending") this.state = "sent";
    } catch (e) {
      this.stop("failed", errText(e));
    }
  }

  private onControl(raw: unknown): void {
    if (typeof raw !== "string") return;
    const m = JSON.parse(raw) as ControlMsg;
    switch (m.type) {
      case "progress":
        this.ackedBytes = Math.max(this.ackedBytes, m.written);
        this.wake();
        break;
      case "error":
        this.stop("failed", m.message);
        break;
      default:
        break;
    }
  }

  private send(msg: ControlMsg): void {
    this.assertOpen();
    this.dc.send(JSON.stringify(msg));
  }

  private assertOpen(): void {
    if (this.state !== "sending" || this.dc.readyState !== "open") {
      throw new Error("connection closed");
    }
  }

  /** Pause while the DataChannel buffer or the unacknowledged window is full. */
  private async waitWindow(): Promise<void> {
    while (this.dc.bufferedAmount > MAX_BUFFERED || this.sentBytes - this.ackedBytes > WINDOW_BYTES) {
      this.assertOpen();
      await this.waitEvent();
    }
    this.assertOpen();
  }

  private waitEvent(): Promise<void> {
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private stop(state: PeerState, error = ""): void {
    if (this.state !== "connecting" && this.state !== "sending") return;
    this.state = state;
    this.error = error;
    if (state === "failed" && this.dc.readyState === "open") {
      try {
        this.dc.send(JSON.stringify({ type: "error", message: error } satisfies ControlMsg));
      } catch {
        // The channel is already unusable; nothing more to tell the receiver.
      }
    }
    this.wake();
    this.pc.close();
  }
}

/**
 * Session for one share link. Owns the signaling connection and one SenderPeer per receiver.
 */
export class SendSession {
  readonly peers = new Map<string, SenderPeer>();
  readonly totalBytes: number;
  joined = false;
  error = "";
  closedReason = "";
  private sig: Signaling;
  private unsub: () => void;

  constructor(
    readonly roomId: string,
    private password: string,
    private files: OutFile[],
    private ice: RTCIceServer[],
  ) {
    this.totalBytes = files.reduce((sum, f) => sum + f.file.size, 0);
    this.sig = new Signaling();
    this.unsub = this.sig.onMessage((m) => this.onServer(m));
  }

  async open(): Promise<void> {
    await this.sig.ready;
    this.sig.send({ type: "join", room_id: this.roomId, role: "sender", password: this.password });
  }

  /** Ends the share: closes every receiver connection and removes the room on the server. */
  close(): void {
    this.unsub();
    for (const p of this.peers.values()) p.close();
    this.sig.close();
  }

  private onServer(m: ServerMsg): void {
    switch (m.type) {
      case "joined":
        this.joined = true;
        break;
      case "peer_joined": {
        const peer = new SenderPeer(m.peer_id as string, this.sig, this.ice, this.files, this.totalBytes);
        this.peers.set(peer.peerId, peer);
        void peer.offer();
        break;
      }
      case "signal":
        void this.peers.get(m.from as string)?.handleSignal(m.data as SignalData);
        break;
      case "peer_left":
        this.peers.get(m.peer_id as string)?.close();
        break;
      case "room_closed":
        this.closedReason = m.reason as string;
        for (const p of this.peers.values()) p.close();
        break;
      case "error":
        this.error = m.code as string;
        break;
      case "socket_closed":
        if (!this.closedReason) this.closedReason = "connection_lost";
        break;
      default:
        break;
    }
  }
}
