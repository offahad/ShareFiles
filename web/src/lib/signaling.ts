// WebSocket client for the signaling server. Carries only small JSON messages.

// Server messages are JSON objects with a `type`; fields are read as needed.
export type ServerMsg = { type: string } & Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export class Signaling {
  readonly ready: Promise<void>;
  private ws: WebSocket;
  private listeners = new Set<(m: ServerMsg) => void>();
  private timer = 0;

  constructor() {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    this.ws = new WebSocket(`${scheme}://${location.host}/ws`);
    this.ready = new Promise<void>((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("Could not reach the signaling server."));
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as ServerMsg;
      this.listeners.forEach((l) => l(m));
    };
    this.ws.onclose = () => {
      window.clearInterval(this.timer);
      this.listeners.forEach((l) => l({ type: "socket_closed" }));
    };
    // Keep idle connections alive through proxies.
    this.timer = window.setInterval(() => this.send({ type: "ping" }), 20_000);
  }

  send(obj: object) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  onMessage(listener: (m: ServerMsg) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    this.send({ type: "leave" });
    window.clearInterval(this.timer);
    this.ws.close();
  }
}
