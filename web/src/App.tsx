import { useEffect, useState } from "react";

type Health = { status: string };

export function App() {
  const [health, setHealth] = useState<string>("checking…");

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json() as Promise<Health>)
      .then((h) => setHealth(h.status))
      .catch(() => setHealth("signaling server unreachable"));
  }, []);

  return (
    <main className="container">
      <h1>Throw</h1>
      <p>Send a large file directly to someone — no upload, no account, nothing stored on our servers.</p>
      <p className="muted">Server status: {health}</p>
    </main>
  );
}
