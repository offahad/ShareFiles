import { useEffect, useReducer, useState } from "react";
import { fetchIceServers, roomStatus } from "../lib/api";
import { ReceiveSession } from "../lib/receiver";
import { DirectorySink, MemorySink, pickDirectory, supportsFolderSave, type FileSink } from "../lib/sinks";
import { fmtBytes } from "../lib/format";
import { errText } from "../lib/protocol";

export function ReceivePage({ roomId }: { roomId: string }) {
  const [status, setStatus] = useState<"checking" | "ok" | "missing">("checking");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState<ReceiveSession | null>(null);
  const [err, setErr] = useState("");
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    roomStatus(roomId)
      .then((s) => setStatus(s.exists ? "ok" : "missing"))
      .catch(() => setStatus("missing"));
  }, [roomId]);

  useEffect(() => {
    const id = setInterval(() => refresh(), 500);
    return () => clearInterval(id);
  }, []);

  useEffect(() => () => session?.close(), [session]);

  // Must stay synchronous up to the folder picker: browsers only allow it from a click.
  function start() {
    setErr("");
    if (!/^\d{6}$/.test(password)) {
      setErr("Enter the 6-digit password.");
      return;
    }
    let sinkPromise: Promise<FileSink>;
    if (supportsFolderSave()) {
      const picked = pickDirectory();
      sinkPromise = picked.then((dir) => new DirectorySink(dir));
    } else {
      sinkPromise = Promise.resolve(new MemorySink());
    }

    sinkPromise
      .then(async (sink) => {
        const ice = await fetchIceServers();
        const s = new ReceiveSession(roomId, password, ice, sink);
        setSession(s);
        await s.join();
      })
      .catch((e: unknown) => {
        // A cancelled folder picker is not an error worth showing.
        if (e instanceof DOMException && e.name === "AbortError") return;
        setErr(errText(e));
      });
  }

  if (status === "checking") {
    return (
      <main className="container">
        <p className="muted">Checking link…</p>
      </main>
    );
  }
  if (status === "missing") {
    return (
      <main className="container">
        <h1>Link not available</h1>
        <p>This link is invalid, or the sender has ended the share or it has expired.</p>
      </main>
    );
  }

  if (!session || session.state === "failed" || session.state === "closed") {
    return (
      <main className="container">
        <h1>Receive a file</h1>
        <p>Enter the 6-digit password from the sender.</p>
        {session?.error && <p className="error">{session.error}</p>}
        <section className="card">
          <input
            className="password-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            placeholder="000000"
            value={password}
            onChange={(e) => setPassword(e.target.value.replace(/\D/g, ""))}
          />
          <button className="primary" onClick={start} disabled={password.length !== 6}>
            Start receiving
          </button>
          {!supportsFolderSave() && (
            <p className="small muted">
              This browser cannot save into a folder. Files will be held in memory and downloaded one by one, so
              very large files may fail. Use Chrome or Edge for big transfers and folders.
            </p>
          )}
          {supportsFolderSave() && (
            <p className="small muted">You will be asked to choose a folder to save into.</p>
          )}
        </section>
        {err && <p className="error">{err}</p>}
      </main>
    );
  }

  const total = session.totalBytes;
  const pct = total > 0 ? Math.min(100, Math.round((session.writtenBytes / total) * 100)) : 0;
  const headline: Record<string, string> = {
    connecting: "Connecting…",
    waiting: "Connected. Waiting for the sender to start…",
    receiving: "Receiving",
    done: "Done. All files saved.",
  };

  return (
    <main className="container">
      <h1>{session.state === "done" ? "Transfer complete" : "Receiving files"}</h1>
      <p>{headline[session.state] ?? session.state}</p>

      {session.totalBytes > 0 && (
        <section className="card">
          <div className="bar">
            <div style={{ width: `${pct}%` }} />
          </div>
          <div className="small muted">
            {fmtBytes(session.writtenBytes)} / {fmtBytes(total)} · {pct}%
          </div>
          {session.currentPath && session.state === "receiving" && (
            <div className="small muted">Now: {session.currentPath}</div>
          )}
        </section>
      )}

      {session.files.length > 0 && (
        <section className="card">
          <ul className="files">
            {session.files.slice(0, 200).map((f, i) => (
              <li key={`${f.path}-${i}`}>
                <span>{f.done ? "✓ " : ""}{f.path}</span>
                <span className="muted">{fmtBytes(f.size)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {session.state === "done" && <p className="ok">Files were saved. You can close this page.</p>}
      {session.error && session.state !== "done" && <p className="error">{session.error}</p>}
    </main>
  );
}
