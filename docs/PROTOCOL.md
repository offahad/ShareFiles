# Throw — প্রোটোকল

দুই স্তরে কথা হয়:

1. **Signaling (WebSocket, JSON)** — কানেকশন সেটআপ; ফাইল এখানে যায় না।
2. **DataChannel (WebRTC, DTLS)** — ফাইলের আসল যাত্রা; কোনো সার্ভার নেই।

---

## 1. HTTP API

| মেথড | পথ | উত্তর |
|------|-----|-------|
| `POST` | `/api/rooms` | `201 {room_id, password, url, expires_at, max_receivers}` |
| `GET` | `/api/rooms/{room_id}` | `{exists, expires_at, receiver_count, sender_online}` |
| `GET` | `/api/ice-servers` | `{iceServers:[{urls, username?, credential?}]}` |
| `GET` | `/api/health` | `{status:"ok"}` |

**`POST /api/rooms`** — সেন্ডার রুম বানালে কল করে। সার্ভারেই 6-ডিজিট পাসওয়ার্ড জেনারেট করে (ক্লায়েন্ট আর মনে-মনে বানায় না)। প্রতি IP-তে রেট-লিমিট।

**`GET /api/ice-servers`** — TURN ক্রেডেনশিয়াল সময়-সীমিত (`<expiry_unix>:<user>` / HMAC-SHA1)।

---

## 2. WebSocket (`/ws`)

একটা কানেকশনে একটা পিয়ার (`sender` বা `receiver`)। সব মেসেজ JSON, এক লাইনে একটা।

### ক্লায়েন্ট → সার্ভার

```json
{"type":"join","room_id":"x7KpQ2","role":"sender","password":"481516"}
{"type":"join","room_id":"x7KpQ2","role":"receiver","password":"481516"}
{"type":"signal","to":"peer_2","data":{"kind":"offer","sdp":"v=0 ..."}}
{"type":"signal","to":"peer_2","data":{"kind":"ice","candidate":{...}}}
{"type":"leave"}
{"type":"ping"}
```

### সার্ভার → ক্লায়েন্ট

```json
{"type":"joined","peer_id":"peer_1","role":"sender","room_id":"x7KpQ2","receivers":["peer_2"]}
{"type":"peer_joined","peer_id":"peer_2","role":"receiver"}
{"type":"peer_left","peer_id":"peer_2"}
{"type":"signal","from":"peer_2","data":{"kind":"answer","sdp":"v=0 ..."}}
{"type":"error","code":"wrong_password","attempts_left":9}
{"type":"error","code":"room_full","message":"..."}
{"type":"error","code":"room_not_found","message":"..."}
{"type":"error","code":"sender_exists","message":"..."}
{"type":"error","code":"rate_limited","retry_after":60}
{"type":"room_closed","reason":"sender_left"|"expired"}
{"type":"pong"}
```

### নিয়ম
- **পাসওয়ার্ড যাচাই** `join`-এ; ভুল হলে `attempts_left` কমে। ১০ বার পর রুম **ধ্বংস**।
- **এক রুমে একজন সেন্ডার।** দ্বিতীয় সেন্ডার → `sender_exists`।
- **সর্বোচ্চ ৫ রিসিভার।** ষষ্ঠ → `room_full`।
- **রিলে:** সার্ভার শুধু `signal` পৌঁছে দেয় — কনটেন্ট পড়ে না, লগ করে না।
- **TTL:** সবাই বের হলে বা TTL (ডিফল্ট ২ ঘণ্টা) শেষ হলে `room_closed` + রুম মুছে যায়।

---

## 3. WebRTC নেগোশিয়েশন

প্রতি রিসিভারের জন্য সেন্ডার একটা `RTCPeerConnection` বানায়:

```
সেন্ডার                                   রিসিভার
  │                                          │
  ├─ new RTCPeerConnection(iceServers)       │
  ├─ createDataChannel("throw", {ordered:true, reliable?})
  ├─ createOffer ─── offer ──(signaling)───► ├─ setRemoteDescription(offer)
  │                                          ├─ createAnswer
  │ ◄── answer ──(signaling)────────────────┤
  ├─ setRemoteDescription(answer)            │
  │◄══════════ ICE candidates (দুই দিক) ═════►│
  │◄══════════ DTLS হ্যান্ডশেক ══════════════►│
  │◄══════════ DataChannel খোলা ════════════►│
```

- **নেগোশিয়েশন প্যাটার্ন:** "perfect negotiation" (উভয় পক্ষ polite-নিয়মে)।
- **DataChannel:** `ordered: true` (ডিফল্ট reliable) — ফাইলের জন্য নির্ভুলতা জরুরি।
- **ICE:** স্ট্রিংক হলে `iceTransportPolicy: "all"`; TURN fallback স্বয়ংক্রিয়।

---

## 4. DataChannel মেসেজ

দুই ধরনের মেসেজ একই চ্যানেলে যায়:

### কন্ট্রোল (টেক্সট / JSON)

```json
{"t":"manifest","transfer_id":"t1","name":"MyFolder","size":123456,
 "files":[{"path":"a/b.mp4","size":123,"type":"video/mp4","lastModified":1735...}]}

{"t":"start","transfer_id":"t1","file_index":0,"offset":0}
{"t":"progress","transfer_id":"t1","file_index":0,"offset":65536}
{"t":"resume","transfer_id":"t1","file_index":0,"offset":65536}
{"t":"pause","transfer_id":"t1"}
{"t":"cancel","transfer_id":"t1"}
{"t":"file_done","transfer_id":"t1","file_index":0}
{"t":"transfer_done","transfer_id":"t1"}
{"t":"error","transfer_id":"t1","message":"disk full"}
```

| মেসেজ | দিক | অর্থ |
|-------|-----|------|
| `manifest` | সেন্ডার→রিসিভার | পুরো ফোল্ডারের গঠন (relative path সহ) |
| `start` | সেন্ডার→রিসিভার | এই ফাইল শুরু; `offset` = রিজিউম পয়েন্ট |
| `progress` | রিসিভার→সেন্ডার | পরবর্তী প্রত্যাশিত অফসেট (উইন্ডো স্লাইড + রিজিউম) |
| `resume` | রিসিভার→সেন্ডার | এই অফসেট থেকে আবার পাঠাও |
| `pause` / `cancel` | যেকোনো দিক | থামাও / বাতিল করো |
| `file_done` | সেন্ডার→রিসিভার | ফাইল সম্পূর্ণ |
| `transfer_done` | সেন্ডার→রিসিভার | সব ফাইল শেষ |
| `error` | যেকোনো দিক | ত্রুটি |

### ডেটা (বাইনারি ArrayBuffer)

শুধু ফাইলের কাঁচা বাইট — কোনো হেডার নেই। কারণ:
- `ordered:true` → চাঙ্ক **ক্রমে** পৌঁছায়।
- `start`/`progress` মেসেজ বলে দেয় কোন ফাইলের কোন অংশ চলছে।
- রিসিভার পেলেই **যোগ** করে ডিস্কে লিখে (অফসেট = প্রাপ্ত বাইটের যোগফল)।

এতে ওভারহেড ~০ (হেডার নেই), আর বড় ফাইলেও কাজ করে।

### চলমান প্রবাহ

```
সেন্ডার:  start{file_index, offset}
          তারপর চাঙ্ক পাঠাও যতক্ষণ:
             bufferedAmount < 8 MiB এবং
             in-flight ≤ 32 চাঙ্ক (~2 MiB) এবং
             progress মোটা না হয়ে আসে
          ◄── progress{offset} এলে উইন্ডো সরাও
          ◄── pause এলে থেমে থাকো
          ◄── resume{offset} এলে সেখান থেকে আবার
```

---

## 5. ফোল্ডার ম্যানিফেস্ট

```json
{
  "t": "manifest",
  "transfer_id": "t1",
  "name": "MyFolder",
  "size": 123456789,
  "files": [
    {"path": "cover.jpg", "size": 20480, "type": "image/jpeg", "lastModified": 1735...},
    {"path": "videos/clip.mp4", "size": 123456789, "type": "video/mp4", "lastModified": 1735...}
  ]
}
```

- `path` সবসময় `/` দিয়ে (cross-platform)।
- রিসিভার `path`-এর `/` ভেঙে ডিরেক্টরি বানায় → **গঠন অটুমেটিক সংরক্ষিত**।
- সেন্ডার `webkitRelativePath` বা File System Access handle থেকে এই তালিকা বানায়।

---

## 6. রিজিউম (বিচ্ছিন্নতা)

1. সংযোগ বিচ্ছিন্ন → WebRTC নিজেই চেষ্টা করে (ICE restart)।
2. না হলে অ্যাপ নতুন `RTCPeerConnection` → আবার offer/answer (signaling দিয়ে)।
3. চ্যানেল খুলে গেলে রিসিভার পাঠায়:
   `{"t":"resume","transfer_id":"t1","file_index":3,"offset":52428800}`
4. সেন্ডার `file.slice(offset, …)` দিয়ে **সেখান থেকেই** পাঠায়।
5. রিসিভার যেহেতু আগের অংশ লিখে রেখেছে, শুধু বাকিটা যোগ হয় → ফাইল অক্ষত।

**নোট:** `offset` বাইট-নির্ভর, চাঙ্ক-নির্ভর নয় — তাই আবার শুরু করলেও ফাইল নির্ভুল থাকে।

---

## 7. ত্রুটি কোড

| কোড | অর্থ |
|-----|------|
| `room_not_found` | রুম নেই বা মেয়াদ শেষ |
| `wrong_password` | ভুল পাসওয়ার্ড (`attempts_left` সহ) |
| `room_full` | ৫ রিসিভার পূর্ণ |
| `sender_exists` | রুমে আগে থেকেই সেন্ডার আছে |
| `peer_gone` | টার্গেট পিয়ার বের হয়েছে |
| `rate_limited` | প্রতি-IP সীমা অতিক্রম |
