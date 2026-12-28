# Throw

ফাইল/ফোল্ডার সরাসরি এক ডিভাইস থেকে অন্য ডিভাইসে — **আপলোড ছাড়াই, অ্যাকাউন্ট ছাড়াই, ইনস্টল ছাড়াই**।
লিংক + পাসওয়ার্ড ভাগ করুন; WebRTC (P2P) এনক্রিপ্টেড চ্যানেলে ফাইল চলে যায়।

> ক্লায়েন্ট ৫ GB ভিডিও ড্রাইভে আপলোড করতে চায় না, আবার ডাউনলোডও করতে চায় না।
> Throw বানানো হয়েছে সেই ঝামেলা থেকেই — ফাইলটা ওয়েবসাইটে ছেড়ে দিন, সাথে সাথে লিংক আর পাসওয়ার্ড পেয়ে যান।

## ডকুমেন্ট

- [ফিচার লিস্ট](docs/FEATURES.md)
- [ওয়ার্কফ্লো](docs/WORKFLOW.md)
- [আর্কিটেকচার](docs/ARCHITECTURE.md)
- [প্রোটোকল](docs/PROTOCOL.md)

## স্ট্যাক

- **ব্যাকএন্ড:** Rust (`axum`) — signaling রিলে + TURN/STUN সমন্বয়
- **ফ্রন্টএন্ড:** React + TypeScript + Vite (PWA)
- **P2P:** WebRTC DataChannel (DTLS এনক্রিপ্টেড)

## কীভাবে কাজ করে

```
সেন্ডার ──(লিংক+পাসওয়ার্ড)──► রিসিভার
   │                              │
   └── WebRTC P2P (ফাইল) ─────────┘   ← সার্ভার ফাইল দেখে না
```

সার্ভার শুধু রুম/পাসওয়ার্ড ম্যানেজ করে ও কানেকশন সেটআপ করায়।

## দ্রুত শুরু (শীঘ্রই যুক্ত হবে)

```bash
docker compose up          # web + signaling + coturn
# ব্রাউজারে http://localhost
```

## Code status (first slice)

- `web/` — React + TypeScript + Vite app. Builds cleanly (`npm run build`). Includes the sender page (drop files/folders, link + 6-digit password + QR, per-receiver progress), the receiver page (password, folder picker via File System Access API, memory fallback), and the WebRTC DataChannel transfer (64 KiB chunks, backpressure by send buffer and by receiver write-acks). **Tested**: the transfer path was run end-to-end in headless Chrome against a temporary stand-in signaling server (not the Rust server). Two receivers, a nested folder, and a 150 MB file all arrived with matching SHA-256 hashes, and the wrong-password counter worked. The script is `web/e2e/transfer.mjs` (`npm run e2e` with `CHROME_PATH` and `BASE_URL` set). Run it against the Rust server once that compiles. **Not yet implemented**: pause/resume after disconnect (offset resume from PROTOCOL.md §6) and the sender-side cancel button.
- `server/` — Rust signaling server (axum). Implements `/api/health`, `POST /api/rooms`, `GET /api/rooms/{id}`, `GET /api/ice-servers` (TURN REST credentials), and `/ws` join + SDP/ICE relay with argon2 password checks, the 10-attempt lockout, the 5-receiver cap, and TTL sweeping. **Not yet compiled or tested**: the sandbox used to write it cannot reach `static.rust-lang.org` or crates.io. Run `cargo build` in `server/` as the first check, and commit the generated `Cargo.lock`.
- `deploy/turnserver.conf` + `docker-compose.yml` — coturn, signaling, and web wiring. Set `TURN_SECRET` and `PUBLIC_BASE_URL` before running `docker compose up --build`.
