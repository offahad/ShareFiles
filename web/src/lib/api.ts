// HTTP calls to the signaling server (same origin; proxied in dev and in Docker).

export interface RoomInfo {
  room_id: string;
  password: string;
  url: string;
  expires_at: number;
  max_receivers: number;
}

export interface RoomStatus {
  exists: boolean;
  receiver_count?: number;
  sender_online?: boolean;
}

export async function createRoom(): Promise<RoomInfo> {
  const r = await fetch("/api/rooms", { method: "POST" });
  if (r.status === 429) throw new Error("Too many links created from your network. Try again later.");
  if (!r.ok) throw new Error(`Could not create a link (server ${r.status}).`);
  return (await r.json()) as RoomInfo;
}

export async function roomStatus(roomId: string): Promise<RoomStatus> {
  const r = await fetch(`/api/rooms/${roomId}`);
  if (!r.ok) return { exists: false };
  return (await r.json()) as RoomStatus;
}

export async function fetchIceServers(): Promise<RTCIceServer[]> {
  const r = await fetch("/api/ice-servers");
  if (!r.ok) return [{ urls: "stun:stun.l.google.com:19302" }];
  const body = (await r.json()) as { iceServers: RTCIceServer[] };
  return body.iceServers;
}
