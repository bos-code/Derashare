import { useCallback, useEffect, useRef, useState } from "react";
import { randomBytes, toBase64 } from "@/lib/bytes";
import {
  PROTOCOL_VERSION,
  WS_URL,
  type ClientMessage,
  type RoomAction,
  type ServerMessage,
} from "@/lib/protocol";
import type { Wire } from "@/lib/secure";

export type Status = "idle" | "connecting" | "connected" | "reconnecting" | "offline";

// ROOM_FULL during a reconnect usually means the server hasn't yet dropped this device's old socket,
// so retry a few times before giving up.
const MAX_RECONNECT_FULL = 6;
const MAX_RECONNECT_DELAY_MS = 30_000;
// Errors after which there is no room to go back to.
const FATAL = ["ROOM_FULL", "ROOM_NOT_FOUND", "BAD_ROOM", "DENIED", "OLD_CLIENT"];

// One ID per page load, so the server can tell a reconnect from a third device.
let pageId = "";
export const deviceId = () => (pageId ||= toBase64(randomBytes(12)));

export type RoomSocketHandlers = {
  onPeer: (connected: boolean) => void;
  onSecure: (wire: Wire) => void;
  // The socket dropped. The direct connection between the devices may well still be fine.
  onDisconnect: () => void;
  // The room was left or rejected: also clear any per-room state.
  onLeave: () => void;
  onError: (message: string) => void;
  // Where to meet if the room is gone (e.g. the server restarted) but the devices already paired.
  fallback: () => RoomAction | null;
};

export function useRoomSocket(handlers: RoomSocketHandlers) {
  const [status, setStatus] = useState<Status>("idle");
  const [room, setRoom] = useState("");
  const [peerPresent, setPeerPresent] = useState(false);
  const [iceServers, setIceServers] = useState<RTCIceServer[] | null>(null);

  const socketRef = useRef<WebSocket | null>(null);
  const desiredAction = useRef<RoomAction | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttempts = useRef(0);
  const intentionalClose = useRef(false);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }, []);

  const resetRoom = useCallback(() => {
    desiredAction.current = null;
    reconnectAttempts.current = 0;
    setRoom("");
    setPeerPresent(false);
    setStatus("idle");
    handlersRef.current.onLeave();
  }, []);

  const connect = useCallback(
    (action: RoomAction, reconnect = false) => {
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      // Detach the previous socket first so its late close event can't schedule a reconnect.
      const old = socketRef.current;
      if (old) {
        old.onopen = old.onmessage = old.onclose = old.onerror = null;
        if (old.readyState <= WebSocket.OPEN) old.close();
      }
      desiredAction.current = action;
      intentionalClose.current = false;
      handlersRef.current.onError("");
      setStatus(reconnect ? "reconnecting" : "connecting");

      const socket = new WebSocket(WS_URL);
      socketRef.current = socket;
      socket.onopen = () =>
        socket.send(JSON.stringify({ ...action, v: PROTOCOL_VERSION, device: deviceId() }));

      socket.onmessage = (event) => {
        if (socketRef.current !== socket) return;
        let data: ServerMessage;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        const h = handlersRef.current;
        if (data.type === "created" || data.type === "joined") {
          if (Array.isArray(data.iceServers)) setIceServers(data.iceServers);
          reconnectAttempts.current = 0;
          setRoom(data.room);
          setStatus("connected");
          setPeerPresent(data.type === "joined" && Boolean(data.peerConnected));
          desiredAction.current =
            action.type === "meet" ? action : { type: "join", room: data.room };
        } else if (data.type === "peer") {
          setPeerPresent(Boolean(data.connected));
          h.onPeer(Boolean(data.connected));
        } else if (data.type === "secure" && data.data) {
          h.onSecure(data.data);
        } else if (data.type === "error") {
          if (reconnectAttempts.current > 0) {
            if (data.code === "ROOM_FULL" && reconnectAttempts.current < MAX_RECONNECT_FULL) {
              socket.close();
              return;
            }
            const next = data.code === "ROOM_NOT_FOUND" && h.fallback();
            if (next) {
              connect(next, true);
              return;
            }
          }
          if (FATAL.includes(data.code)) {
            intentionalClose.current = true;
            socket.close();
            resetRoom();
          }
          h.onError(data.message || "Something went wrong.");
        }
      };

      socket.onclose = () => {
        if (socketRef.current !== socket || intentionalClose.current) return;
        setPeerPresent(false);
        handlersRef.current.onDisconnect();
        const next = desiredAction.current;
        if (next && next.type !== "create") {
          setStatus("reconnecting");
          const delay = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** reconnectAttempts.current++);
          reconnectTimer.current = setTimeout(() => connect(next, true), delay);
        } else setStatus("offline");
      };

      socket.onerror = () => {
        if (socketRef.current === socket)
          handlersRef.current.onError("Could not reach the Dera Share server.");
      };
    },
    [resetRoom],
  );

  const leave = useCallback(() => {
    intentionalClose.current = true;
    if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
    socketRef.current?.close();
    socketRef.current = null;
    resetRoom();
    handlersRef.current.onError("");
  }, [resetRoom]);

  useEffect(
    () => () => {
      intentionalClose.current = true;
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      socketRef.current?.close();
    },
    [],
  );

  return { status, room, peerPresent, iceServers, connect, leave, send };
}
