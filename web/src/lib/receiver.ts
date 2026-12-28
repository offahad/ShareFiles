// Receiver side. Joins a room, answers the sender's offer, and writes incoming bytes in order.

import { Signaling, type ServerMsg } from "./signaling";
import {
  describeJoinError,
  errText,
  type ControlMsg,
  type SignalData,
} from "./protocol";
import type { FileSink } from "./sinks";

export type RecvState = "connecting" | "waiting" | "receiving" | "done" | "failed" | "closed";

export interface IncomingFile {
  path: string;
  size: number;
  done: boolean;
}

export class ReceiveSession {
  state: RecvState = "connecting";
  error = "";
  files: IncomingFile[] = [];
  totalBytes = 0;
  /** Bytes written to the sink so far (cumulative across files). */
  writtenBytes = 0;
  currentPath = "";

  private sig: Signaling;
  private unsub: () => void;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private remoteSet = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  /** Serializes sink operations so writes land in order, one at a time. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private roomId: string,
    private password: string,
    private ice: RTCIceServer[],
    private sink: FileSink,
  ) {
    this.sig = new Signaling();
    this.unsub = this.sig.onMessage((m) => this.onServer(m));
  }

  async join(): Promise<void> {
    try {
      await this.sig.ready;
      this.sig.send({ type: "join", room_id: this.roomId, role: "receiver", password: this.password });
    } catch (e) {
      this.stopWith("failed", errText(e));
    }
  }

  close(): void {
    this.unsub();
    if (this.state !== "done") this.stopWith("closed", "left");
    this.sig.close();
  }

  private onServer(m: ServerMsg): void {
    switch (m.type) {
      case "joined":
        this.state = "waiting";
        break;
      case "signal": {
        const d = m.data as SignalData;
        if (d.kind === "offer" && d.sdp) void this.onOffer(m.from as string, d.sdp);
        else if (d.kind === "ice" && d.candidate) void this.onIce(d.candidate);
        break;
      }
      case "error":
        this.stopWith("failed", describeJoinError({ code: String(m.code), attempts_left: m.attempts_left as number | undefined }));
        this.unsub();
        this.sig.close();
        break;
      case "room_closed": {
        const reason = m.reason as string;
        if (this.state !== "done") {
          this.stopWith("closed", reason === "expired" ? "This share has expired." : reason === "sender_left" ? "The sender ended the share." : `Share closed (${reason}).`);
        }
        break;
      }
      case "socket_closed":
        if (this.state === "waiting" || this.state === "connecting" || this.state === "receiving") {
          this.stopWith("failed", "Lost connection to the signaling server.");
        }
        break;
      default:
        break;
    }
  }

  private async onOffer(from: string, sdp: string): Promise<void> {
    try {
      const pc = new RTCPeerConnection({ iceServers: this.ice });
      this.pc = pc;
      pc.onicecandidate = (e) => {
        if (e.candidate) {
          this.sig.send({ type: "signal", to: from, data: { kind: "ice", candidate: e.candidate.toJSON() } });
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") this.stopWith("failed", "Connection to the sender failed.");
      };
      pc.ondatachannel = (e) => {
        const dc = e.channel;
        dc.binaryType = "arraybuffer";
        dc.onmessage = (ev) => this.onData(ev.data);
        dc.onclose = () => {
          if (this.state === "receiving") this.stopWith("failed", "Connection closed before the transfer finished.");
        };
        this.dc = dc;
      };

      await pc.setRemoteDescription({ type: "offer", sdp });
      this.remoteSet = true;
      for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sig.send({ type: "signal", to: from, data: { kind: "answer", sdp: answer.sdp } });
    } catch (e) {
      this.stopWith("failed", errText(e));
    }
  }

  private async onIce(c: RTCIceCandidateInit): Promise<void> {
    if (!this.remoteSet || !this.pc) {
      this.pendingIce.push(c);
      return;
    }
    await this.pc.addIceCandidate(c).catch(() => undefined);
  }

  private onData(data: unknown): void {
    if (typeof data === "string") {
      const m = JSON.parse(data) as ControlMsg;
      switch (m.type) {
        case "manifest":
          this.files = m.files.map((f) => ({ path: f.path, size: f.size, done: false }));
          this.totalBytes = m.total;
          this.state = "receiving";
          break;
        case "start":
          this.enqueue(async () => {
            this.currentPath = m.path;
            await this.sink.open(m.path);
          });
          break;
        case "file_done":
          this.enqueue(async () => {
            await this.sink.close();
            const f = this.files[m.index];
            if (f) f.done = true;
          });
          break;
        case "transfer_done":
          this.enqueue(async () => {
            this.state = "done";
          });
          break;
        case "error":
          this.stopWith("failed", `Sender stopped: ${m.message}`);
          break;
        default:
          break;
      }
    } else if (data instanceof ArrayBuffer) {
      this.enqueue(async () => {
        await this.sink.write(data);
        this.writtenBytes += data.byteLength;
        // Confirm each write so the sender can keep its window moving.
        this.sendCtl({ type: "progress", written: this.writtenBytes });
      });
    }
  }

  private enqueue(op: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.state === "failed" || this.state === "closed") return;
      try {
        await op();
      } catch (e) {
        this.stopWith("failed", errText(e));
      }
    });
  }

  private sendCtl(msg: ControlMsg): void {
    if (this.dc?.readyState === "open") this.dc.send(JSON.stringify(msg));
  }

  private stopWith(state: RecvState, message: string): void {
    if (this.state === "done" || this.state === "failed" || this.state === "closed") return;
    this.state = state;
    this.error = message;
    // Drop the partially written file, after any writes already queued.
    this.queue = this.queue.then(() => this.sink.abort()).catch(() => undefined);
    this.sendCtl({ type: "error", message });
    this.pc?.close();
  }
}
