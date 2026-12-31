// Messages exchanged with the realtime server (server/src/realtime.ts). Incoming data is untrusted
// JSON, so handlers still check the fields they use at runtime.
import type { Wire } from "./secure.ts";

export const PROTOCOL_VERSION = 2;

export type ErrorCode =
  | "BAD_JSON"
  | "BAD_ROOM"
  | "DENIED"
  | "NOT_IN_ROOM"
  | "OLD_CLIENT"
  | "RATE_LIMITED"
  | "ROOM_FULL"
  | "ROOM_NOT_FOUND"
  | "SERVER_BUSY"
  | "SERVER_ERROR"
  | "UNKNOWN_TYPE";

export type ServerMessage =
  | { type: "created"; room: string; iceServers?: RTCIceServer[] }
  | { type: "joined"; room: string; peerConnected: boolean; iceServers?: RTCIceServer[] }
  | { type: "peer"; connected: boolean }
  | { type: "secure"; data: Wire }
  | { type: "presence"; id: string; online: boolean }
  | { type: "invite"; id: string }
  | { type: "error"; code: ErrorCode; message: string };

export type RoomAction =
  { type: "create" } | { type: "join"; room: string } | { type: "meet"; id: string };

export type ClientMessage =
  RoomAction | { type: "secure"; data: Wire } | { type: "kick" } | { type: "watch"; ids: string[] };

// What the two devices say to each other, inside the encryption.
export type AppMessage =
  | { t: "approve"; channelOpen: boolean }
  | { t: "bye" }
  | { t: "text"; text: string; id: string }
  | { t: "offer" | "answer"; sdp: RTCSessionDescriptionInit }
  | { t: "ice"; candidate: RTCIceCandidateInit }
  | { t: "remember"; secret: string; name: string }
  | { t: "remembered"; name: string };

export const WS_URL = process.env.NEXT_PUBLIC_WS_URL || "ws://localhost:8080";
export const MAX_TEXT_LENGTH = 50_000;
