import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, /api and /ws are proxied to the Rust signaling server so the
// browser only ever talks to its own origin (no hard-coded localhost).
const signalingTarget = process.env.SIGNALING_URL ?? "http://localhost:8080";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    allowedHosts: true,
    proxy: {
      "/api": { target: signalingTarget, changeOrigin: true },
      "/ws": { target: signalingTarget.replace(/^http/, "ws"), ws: true, changeOrigin: true },
    },
  },
});
