// Shared constants and message types. Must stay in sync with docs/PROTOCOL.md.

/** Bytes per DataChannel binary message. */
export const CHUNK_SIZE = 64 * 1024;
/** Sender pauses while the DataChannel send buffer is above this. */
export const MAX_BUFFERED = 8 * 1024 * 1024;
/** Sender resumes once the send buffer drops below this. */
export const LOW_WATER = 4 * 1024 * 1024;
/** Max bytes sent but not yet confirmed written by the receiver. */
export const WINDOW_BYTES = 32 * 1024 * 1024;
/** Server-enforced receiver cap per share link. */
export const MAX_RECEIVERS = 5;

export interface ManifestFile {
  path: string;
  size: number;
  type: string;
  lastModified: number;
}

/** JSON control messages carried on the DataChannel. */
export type ControlMsg =
  | { type: "manifest"; total: number; files: ManifestFile[] }
  | { type: "start"; index: number; path: string; size: number }
  | { type: "file_done"; index: number }
  | { type: "transfer_done" }
  | { type: "progress"; written: number }
  | { type: "error"; message: string };

/** Signaling relay payload: SDP or ICE, as sent by the other peer. */
export interface SignalData {
  kind: string;
  sdp?: string;
  candidate?: RTCIceCandidateInit;
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function describeJoinError(m: { code: string; attempts_left?: number }): string {
  switch (m.code) {
    case "wrong_password":
      return `Wrong password. ${m.attempts_left ?? 0} attempts left.`;
    case "room_not_found":
      return "This link is invalid or has expired.";
    case "room_full":
      return "This share already has the maximum of 5 receivers.";
    case "sender_offline":
      return "The sender is not online yet. Ask them to keep the page open, then try again.";
    case "sender_exists":
      return "Another sender is already attached to this link.";
    case "rate_limited":
      return "Too many attempts. Please wait and try again.";
    default:
      return `Error: ${m.code}`;
  }
}

export function describeRoomClosed(reason: string): string {
  switch (reason) {
    case "sender_left":
      return "The sender ended the share.";
    case "expired":
      return "This share has expired.";
    case "too_many_attempts":
      return "This share was closed after too many wrong passwords.";
    default:
      return `Share closed (${reason}).`;
  }
}
