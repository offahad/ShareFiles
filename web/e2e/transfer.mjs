// End-to-end transfer test (headless Chrome via puppeteer-core).
//
// Sender uploads a nested folder plus a large file. Two receivers join with the password:
//   - one with a folder picker (File System Access path, keeps structure)
//   - one without a picker (memory/download fallback)
// Every received file's SHA-256 is compared with the original.
//
// Requirements: a running signaling server and web app (see README), and a Chrome/Chromium binary.
//   CHROME_PATH=/usr/bin/chromium BASE_URL=http://localhost:5173 BIG_MB=150 node e2e/transfer.mjs
//
// Note: headless Chrome has no folder-picker dialog, so the folder receiver is given an in-memory
// directory stub. This verifies the write logic and ordering, not the real disk writes.

import puppeteer from "puppeteer-core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:5173";
const CHROME = process.env.CHROME_PATH;
const BIG_MB = Number(process.env.BIG_MB ?? 150);
if (!CHROME) {
  console.error("Set CHROME_PATH to a Chrome/Chromium binary.");
  process.exit(2);
}

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "throw-data-"));
const DL = fs.mkdtempSync(path.join(os.tmpdir(), "throw-dl-"));
fs.mkdirSync(path.join(DATA, "photos/2026/trip"), { recursive: true });
fs.writeFileSync(path.join(DATA, "photos/readme.txt"), crypto.randomBytes(1234));
fs.writeFileSync(path.join(DATA, "photos/empty.txt"), "");
fs.writeFileSync(path.join(DATA, "photos/2026/trip/clip.bin"), crypto.randomBytes(5_000_000));
fs.writeFileSync(path.join(DATA, "big.bin"), crypto.randomBytes(BIG_MB * 1024 * 1024));

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const walk = (d, rel = "") =>
  fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name), rel + e.name + "/") : [[rel + e.name, path.join(d, e.name)]],
  );
const expected = Object.fromEntries(walk(DATA).map(([rel, abs]) => [rel, sha(fs.readFileSync(abs))]));

// In-memory directory tree standing in for showDirectoryPicker().
const FS_STUB = () => {
  window.__fsFiles = {};
  const dir = (p) => ({
    getDirectoryHandle: async (name) => dir(p ? p + "/" + name : name),
    getFileHandle: async (name) => ({
      createWritable: async () => {
        const key = (p ? p + "/" : "") + name;
        const parts = [];
        window.__fsFiles[key] = parts;
        return {
          write: async (d) => parts.push(new Uint8Array(d.slice(0))),
          close: async () => {},
          abort: async () => {
            delete window.__fsFiles[key];
          },
        };
      },
    }),
  });
  window.showDirectoryPicker = async () => dir("");
};
const NO_PICKER = () => {
  delete window.showDirectoryPicker;
};

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 0,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
let ok = true;
try {
  const cdp = await browser.target().createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL, eventsEnabled: false });

  const sender = await browser.newPage();
  sender.on("pageerror", (e) => log("SENDER PAGE ERROR", e.message));
  await sender.goto(BASE + "/", { waitUntil: "networkidle0" });
  const inputs = await sender.$$("input[type=file]");
  await inputs[1].uploadFile(path.join(DATA, "photos")); // folder: keeps structure
  await inputs[0].uploadFile(path.join(DATA, "big.bin"));
  await sender.waitForFunction(() => document.querySelectorAll(".files li").length >= 4, { timeout: 60000 });
  await sender.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Create link")).click());
  await sender.waitForSelector(".password", { timeout: 20000 });
  const password = (await sender.$eval(".password", (e) => e.textContent)).trim();
  const link = await sender.$eval("input[readonly]", (e) => e.value);
  log("share created");

  async function receiver(useFolderStub, wrongFirst) {
    const p = await browser.newPage();
    p.on("pageerror", (e) => log("RECEIVER PAGE ERROR", e.message));
    await p.evaluateOnNewDocument(useFolderStub ? FS_STUB : NO_PICKER);
    await p.goto(link, { waitUntil: "networkidle0" });
    await p.waitForSelector(".password-input");
    const clickStart = () =>
      p.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Start receiving")).click());
    if (wrongFirst) {
      await p.type(".password-input", password[0] === "1" ? "200000" : "100000");
      await clickStart();
      await p.waitForFunction(() => document.querySelector(".error")?.textContent.includes("Wrong password"), { timeout: 20000 });
      log("wrong password rejected:", await p.$eval(".error", (e) => e.textContent));
      await p.click(".password-input", { clickCount: 3 });
    }
    await p.type(".password-input", password);
    await clickStart();
    return p;
  }

  const rFolder = await receiver(true, true);
  const rMemory = await receiver(false, false);
  const t0 = Date.now();

  const pending = new Map([["folder receiver", rFolder], ["memory receiver", rMemory]]);
  while (pending.size && Date.now() - t0 < 900_000) {
    for (const [name, p] of [...pending]) {
      const snap = await p.evaluate(() => ({
        done: document.querySelector("h1")?.textContent === "Transfer complete",
        err: document.querySelector(".error")?.textContent ?? "",
      }));
      if (snap.err) {
        log(name, "ERROR:", snap.err);
        ok = false;
        pending.delete(name);
      } else if (snap.done) {
        log(name, "complete in", ((Date.now() - t0) / 1000).toFixed(1), "s");
        pending.delete(name);
      }
    }
    if (pending.size) await new Promise((r) => setTimeout(r, 2000));
  }
  if (pending.size) {
    log("TIMEOUT waiting for", [...pending.keys()]);
    ok = false;
  }

  // Sender should show every receiver as complete.
  const states = await sender.$$eval(".state", (els) => els.map((e) => e.textContent));
  log("sender receiver states:", states);
  if (!states.every((s) => s === "Complete") || states.length !== 2) ok = false;

  // Folder receiver: compare the in-memory files.
  const folderHashes = await rFolder.evaluate(async () => {
    const out = {};
    for (const [k, parts] of Object.entries(window.__fsFiles ?? {})) {
      const d = await crypto.subtle.digest("SHA-256", await new Blob(parts).arrayBuffer());
      out[k] = Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    return out;
  }).catch(() => ({}));
  for (const [rel, h] of Object.entries(expected)) {
    const match = folderHashes[rel] === h;
    ok = ok && match;
    log(match ? "OK  " : "FAIL", "folder receiver:", rel);
  }

  // Memory receiver: downloads are flat, so match by base name.
  const downloads = fs.readdirSync(DL);
  for (const [rel, h] of Object.entries(expected)) {
    const name = path.basename(rel);
    const file = downloads.find((d) => d === name);
    const match = !!file && sha(fs.readFileSync(path.join(DL, file))) === h;
    ok = ok && match;
    log(match ? "OK  " : "FAIL", "memory receiver:", name);
  }
} finally {
  await browser.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(DL, { recursive: true, force: true });
}
log(ok ? "ALL CHECKS PASSED" : "SOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
