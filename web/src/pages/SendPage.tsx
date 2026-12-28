import { useEffect, useReducer, useRef, useState, type DragEvent } from "react";
import QRCode from "qrcode";
import { createRoom, fetchIceServers, type RoomInfo } from "../lib/api";
import { collectFromDrop, collectFromInput, type OutFile } from "../lib/files";
import { SendSession } from "../lib/sender";
import { describeRoomClosed, errText, MAX_RECEIVERS } from "../lib/protocol";
import { fmtBytes } from "../lib/format";

export function SendPage() {
  const [files, setFiles] = useState<OutFile[]>([]);
  const [room, setRoom] = useState<RoomInfo | null>(null);
  const [qr, setQr] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const sessionRef = useRef<SendSession | null>(null);

  // Re-render twice a second so progress stays live.
  useEffect(() => {
    const id = setInterval(() => refresh(), 500);
    return () => clearInterval(id);
  }, []);

  // Closing the tab ends the share.
  useEffect(() => () => sessionRef.current?.close(), []);

  const total = files.reduce((sum, f) => sum + f.file.size, 0);

  function addFiles(more: OutFile[]) {
    setFiles((prev) => [...prev, ...more]);
  }

  async function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragOver(false);
    if (room) return;
    addFiles(await collectFromDrop(e.dataTransfer));
  }

  async function startShare() {
    setBusy(true);
    setErr("");
    try {
      const [info, ice] = await Promise.all([createRoom(), fetchIceServers()]);
      const session = new SendSession(info.room_id, info.password, files, ice);
      sessionRef.current = session;
      await session.open();
      setQr(await QRCode.toDataURL(info.url, { width: 240, margin: 1 }));
      setRoom(info);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }

  function endShare() {
    sessionRef.current?.close();
    sessionRef.current = null;
    setRoom(null);
    setQr("");
    setFiles([]);
  }

  const session = sessionRef.current;

  if (room && session) {
    const peers = Array.from(session.peers.values());
    const active = peers.filter((p) => p.state === "connecting" || p.state === "sending").length;
    return (
      <main className="container">
        <h1>Your share is live</h1>
        <p className="muted">
          {files.length} file{files.length === 1 ? "" : "s"} · {fmtBytes(total)}. Keep this tab open until
          every receiver is done.
        </p>

        <section className="card">
          <label className="label">Link</label>
          <div className="row">
            <input className="grow" readOnly value={room.url} onFocus={(e) => e.currentTarget.select()} />
            <button onClick={() => navigator.clipboard?.writeText(room.url)}>Copy</button>
          </div>

          <div className="row spread">
            <div>
              <label className="label">Password</label>
              <div className="password">{room.password}</div>
            </div>
            {qr && <img className="qr" src={qr} alt="QR code for the link" />}
          </div>
          <p className="muted small">The receiver needs both the link and the password.</p>
        </section>

        <section className="card">
          <h2>
            Receivers {peers.length}/{MAX_RECEIVERS}
          </h2>
          {!session.joined && <p className="muted">Connecting to the signaling server…</p>}
          {session.joined && peers.length === 0 && <p className="muted">Waiting for receivers…</p>}
          {peers.map((p, i) => {
            const pct = total > 0 ? Math.min(100, Math.round((p.sentBytes / total) * 100)) : 0;
            return (
              <div className="peer" key={p.peerId}>
                <div className="row spread">
                  <span>Receiver {i + 1}</span>
                  <span className={`state state-${p.state}`}>{labelFor(p.state)}</span>
                </div>
                <div className="bar">
                  <div style={{ width: `${pct}%` }} />
                </div>
                <div className="small muted">
                  {fmtBytes(p.sentBytes)} / {fmtBytes(total)}
                  {p.error ? ` · ${p.error}` : ""}
                </div>
              </div>
            );
          })}
          {active > 0 && <p className="small muted">Sending to {active} receiver{active === 1 ? "" : "s"}.</p>}
          {session.closedReason && <p className="error">Share closed: {describeRoomClosed(session.closedReason)}</p>}
          {session.error && <p className="error">Server: {session.error}</p>}
        </section>

        <button className="danger" onClick={endShare}>
          End share
        </button>
      </main>
    );
  }

  return (
    <main className="container">
      <h1>Throw</h1>
      <p>
        Send a large file straight to someone. Nothing is uploaded and no account is needed. The file goes
        directly from your device to theirs.
      </p>

      <section
        className={`drop ${dragOver ? "over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        <p>Drop files or folders here</p>
        <div className="row center">
          <label className="button">
            Choose files
            <input type="file" multiple hidden onChange={(e) => addFiles(collectFromInput(e.target.files))} />
          </label>
          <label className="button">
            Choose folder
            <input
              type="file"
              hidden
              // Non-standard but widely supported attribute for folder selection.
              {...{ webkitdirectory: "" }}
              onChange={(e) => addFiles(collectFromInput(e.target.files))}
            />
          </label>
        </div>
      </section>

      {files.length > 0 && (
        <section className="card">
          <div className="row spread">
            <strong>
              {files.length} file{files.length === 1 ? "" : "s"} · {fmtBytes(total)}
            </strong>
            <button className="linkish" onClick={() => setFiles([])}>
              Clear
            </button>
          </div>
          <ul className="files">
            {files.slice(0, 50).map((f, i) => (
              <li key={`${f.path}-${i}`}>
                <span>{f.path}</span>
                <span className="muted">{fmtBytes(f.file.size)}</span>
              </li>
            ))}
            {files.length > 50 && <li className="muted">…and {files.length - 50} more</li>}
          </ul>
        </section>
      )}

      {err && <p className="error">{err}</p>}

      <button className="primary" disabled={files.length === 0 || busy} onClick={startShare}>
        {busy ? "Creating link…" : "Create link"}
      </button>
    </main>
  );
}

function labelFor(state: string): string {
  switch (state) {
    case "connecting":
      return "Connecting";
    case "sending":
      return "Sending";
    case "sent":
      return "Complete";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Failed";
    case "closed":
      return "Left";
    default:
      return state;
  }
}
