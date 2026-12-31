import { createServer, type IncomingMessage, type Server } from "node:http";
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";

// Clients and server must agree on the message format. Older pages are told to refresh.
export const PROTOCOL_VERSION = 2;
// Room for 50,000 characters of text once encrypted and base64 encoded.
const MAX_PAYLOAD = 256 * 1024;
// Remembered devices one connection may watch for.
const MAX_WATCHED = 20;
// Meeting IDs are derived from a pairing secret, so they are long and unguessable.
const MEETING_ID = /^[A-Za-z0-9_-]{32,64}$/;

export type RealtimeOptions = {
  // Frontend origins allowed to connect. Empty allows any origin (local development).
  allowedOrigins: string[];
  // Behind a reverse proxy (Render, Railway) the client IP is in x-forwarded-for.
  trustProxy: boolean;
  maxRooms: number;
  // How long an empty room (and its code) stays reserved so a device can reconnect.
  roomGraceMs: number;
  heartbeatMs: number;
  // Room create/join attempts allowed per IP per window. Makes guessing 6-digit codes impractical.
  roomAttemptsPerWindow: number;
  roomAttemptWindowMs: number;
  // Any message type, per connection. Generous enough for WebRTC ICE bursts.
  messagesPerWindow: number;
  messageWindowMs: number;
  // ICE servers handed to clients for WebRTC. TURN relays file transfers when a direct connection
  // is impossible (symmetric NAT, many mobile networks).
  stunUrls: string[];
  turnUrls: string[];
  // coturn-style shared secret (`use-auth-secret`): each join gets short-lived credentials.
  turnSecret?: string;
  // Or fixed credentials, e.g. from a hosted TURN provider.
  turnUsername?: string;
  turnCredential?: string;
  turnTtlSeconds: number;
};

export const defaultOptions: RealtimeOptions = {
  allowedOrigins: [],
  trustProxy: false,
  maxRooms: 10_000,
  roomGraceMs: 5 * 60 * 1000,
  heartbeatMs: 25_000,
  roomAttemptsPerWindow: 15,
  roomAttemptWindowMs: 60_000,
  messagesPerWindow: 300,
  messageWindowMs: 10_000,
  stunUrls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"],
  turnUrls: [],
  turnTtlSeconds: 12 * 60 * 60,
};

export type IceServer = { urls: string[]; username?: string; credential?: string };

export function buildIceServers(options: RealtimeOptions, now = Date.now()): IceServer[] {
  const servers: IceServer[] = [];
  if (options.stunUrls.length) servers.push({ urls: options.stunUrls });
  if (options.turnUrls.length && options.turnSecret) {
    const expiry = Math.floor(now / 1000) + options.turnTtlSeconds;
    const username = `${expiry}:${randomBytes(6).toString("hex")}`;
    const credential = createHmac("sha1", options.turnSecret).update(username).digest("base64");
    servers.push({ urls: options.turnUrls, username, credential });
  } else if (options.turnUrls.length && options.turnUsername && options.turnCredential) {
    servers.push({
      urls: options.turnUrls,
      username: options.turnUsername,
      credential: options.turnCredential,
    });
  }
  return servers;
}

type Client = WebSocket & {
  room?: string;
  // Random per page load. Lets a reconnecting page replace its own dead socket.
  device?: string;
  watching?: Set<string>;
  alive?: boolean;
  ip?: string;
  messageCount?: number;
  messageWindowStart?: number;
};
type Room = { clients: Set<Client>; host?: string; cleanup?: NodeJS.Timeout };

export function createRealtimeServer(overrides: Partial<RealtimeOptions> = {}): {
  httpServer: Server;
  close: () => Promise<void>;
} {
  const options = { ...defaultOptions, ...overrides };
  const rooms = new Map<string, Room>();
  // Meeting ID -> idle pages that would like to know when the other device is around.
  const watchers = new Map<string, Set<Client>>();

  const httpServer = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
      });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Dera Share realtime server");
  });

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_PAYLOAD,
    verifyClient: ({ origin }: { origin: string }) =>
      options.allowedOrigins.length === 0 || options.allowedOrigins.includes(origin),
  });

  const roomAttempts = new Map<string, { count: number; windowStart: number }>();
  function allowRoomAttempt(ip: string) {
    const now = Date.now();
    const entry = roomAttempts.get(ip);
    if (!entry || now - entry.windowStart >= options.roomAttemptWindowMs) {
      roomAttempts.set(ip, { count: 1, windowStart: now });
      return true;
    }
    entry.count++;
    return entry.count <= options.roomAttemptsPerWindow;
  }
  function allowMessage(ws: Client) {
    const now = Date.now();
    if (!ws.messageWindowStart || now - ws.messageWindowStart >= options.messageWindowMs) {
      ws.messageWindowStart = now;
      ws.messageCount = 0;
    }
    ws.messageCount = (ws.messageCount || 0) + 1;
    return ws.messageCount <= options.messagesPerWindow;
  }
  function clientIp(req: IncomingMessage) {
    const forwarded = req.headers["x-forwarded-for"];
    if (options.trustProxy && typeof forwarded === "string" && forwarded)
      return forwarded.split(",")[0].trim();
    return req.socket.remoteAddress || "unknown";
  }
  function send(ws: WebSocket, payload: object) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  }
  function generateRoomCode() {
    for (let i = 0; i < 20; i++) {
      const code = randomInt(100000, 1000000).toString();
      if (!rooms.has(code)) return code;
    }
    throw new Error("Could not allocate a room code");
  }
  function relay(ws: Client, payload: object) {
    if (!ws.room) return;
    const room = rooms.get(ws.room);
    if (!room) return;
    for (const client of room.clients) if (client !== ws) send(client, payload);
  }
  function sendError(ws: WebSocket, code: string, message: string) {
    send(ws, { type: "error", code, message });
  }
  // Is anyone other than this page watching for, or waiting in, this meeting?
  function isOnline(id: string, asker: Client) {
    const others = [...(watchers.get(id) ?? []), ...(rooms.get(id)?.clients ?? [])];
    return others.some((client) => client !== asker && client.device !== asker.device);
  }
  function announce(id: string) {
    for (const client of watchers.get(id) ?? [])
      send(client, { type: "presence", id, online: isOnline(id, client) });
  }
  function unwatch(ws: Client) {
    const ids = ws.watching;
    if (!ids) return;
    ws.watching = undefined;
    for (const id of ids) {
      const set = watchers.get(id);
      set?.delete(ws);
      if (set && set.size === 0) watchers.delete(id);
      announce(id);
    }
  }
  function joinRoom(ws: Client, code: string, created = false) {
    const room = rooms.get(code);
    if (!room) {
      sendError(ws, "ROOM_NOT_FOUND", "That room does not exist or has expired.");
      return false;
    }
    // A page that reconnects before the heartbeat noticed its old socket takes that slot back.
    for (const client of [...room.clients])
      if (client !== ws && ws.device && client.device === ws.device) {
        detach(client);
        client.terminate();
      }
    if (room.clients.size >= 2 && !room.clients.has(ws)) {
      sendError(ws, "ROOM_FULL", "That room already has two devices.");
      return false;
    }
    if (room.cleanup) {
      clearTimeout(room.cleanup);
      room.cleanup = undefined;
    }
    room.clients.add(ws);
    ws.room = code;
    send(ws, {
      ...(created ? { type: "created" } : { type: "joined", peerConnected: room.clients.size > 1 }),
      room: code,
      iceServers: buildIceServers(options),
    });
    relay(ws, { type: "peer", connected: true });
    return true;
  }
  function detach(ws: Client) {
    if (!ws.room) return;
    const code = ws.room;
    const room = rooms.get(code);
    ws.room = undefined;
    if (!room) return;
    room.clients.delete(ws);
    for (const client of room.clients) send(client, { type: "peer", connected: false });
    if (room.clients.size === 0) {
      clearTimeout(room.cleanup);
      room.cleanup = setTimeout(() => {
        const current = rooms.get(code);
        if (current && current.clients.size === 0) rooms.delete(code);
      }, options.roomGraceMs);
    }
    announce(code);
  }

  function handleMessage(ws: Client, raw: WebSocket.RawData) {
    let data: any;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      sendError(ws, "BAD_JSON", "Invalid message.");
      return;
    }
    if (!data || typeof data !== "object" || typeof data.type !== "string") {
      sendError(ws, "BAD_JSON", "Invalid message.");
      return;
    }
    const { type } = data;
    if (typeof data.device === "string") ws.device = data.device.slice(0, 64);

    if (type === "create" || type === "join" || type === "meet") {
      if (data.v !== PROTOCOL_VERSION) {
        sendError(ws, "OLD_CLIENT", "Dera Share was updated. Refresh the page and try again.");
        return;
      }
      if (!allowRoomAttempt(ws.ip || "unknown")) {
        sendError(ws, "RATE_LIMITED", "Too many attempts. Wait a minute and try again.");
        return;
      }
      const id = String((type === "meet" ? data.id : data.room) || "");
      if (type === "join" && !/^\d{6}$/.test(id)) {
        sendError(ws, "BAD_ROOM", "Room codes contain exactly 6 digits.");
        return;
      }
      if (type === "meet" && !MEETING_ID.test(id)) {
        sendError(ws, "BAD_ROOM", "That pairing is invalid.");
        return;
      }
      const needsRoom = type === "create" || (type === "meet" && !rooms.has(id));
      if (needsRoom && rooms.size >= options.maxRooms) {
        sendError(ws, "SERVER_BUSY", "The server is busy. Try again shortly.");
        return;
      }
      detach(ws);
      unwatch(ws);
      if (type === "create") {
        const code = generateRoomCode();
        rooms.set(code, { clients: new Set(), host: ws.device });
        joinRoom(ws, code, true);
        return;
      }
      if (type === "meet" && needsRoom) rooms.set(id, { clients: new Set() });
      if (joinRoom(ws, id) && type === "meet") {
        // Invite the other remembered device, if it is sitting on its home screen.
        for (const client of watchers.get(id) ?? [])
          if (client.device !== ws.device) send(client, { type: "invite", id });
        announce(id);
      }
      return;
    }
    if (type === "watch") {
      const ids: string[] = Array.isArray(data.ids)
        ? data.ids.filter((id: unknown) => typeof id === "string" && MEETING_ID.test(id))
        : [];
      unwatch(ws);
      ws.watching = new Set(ids.slice(0, MAX_WATCHED));
      for (const id of ws.watching) {
        const set = watchers.get(id) ?? new Set<Client>();
        set.add(ws);
        watchers.set(id, set);
        announce(id);
      }
      return;
    }
    // End-to-end encrypted traffic between the two devices. Nothing is stored or inspected.
    if (type === "secure") {
      if (!ws.room) {
        sendError(ws, "NOT_IN_ROOM", "Join a room first.");
        return;
      }
      relay(ws, { type: "secure", data: data.data });
      return;
    }
    // The room's creator turns away a device it did not approve.
    if (type === "kick") {
      const room = ws.room ? rooms.get(ws.room) : undefined;
      if (!room || !ws.device || room.host !== ws.device) return;
      for (const client of [...room.clients])
        if (client !== ws) {
          sendError(client, "DENIED", "The other device did not allow this connection.");
          detach(client);
        }
      return;
    }
    sendError(ws, "UNKNOWN_TYPE", "Unknown request.");
  }

  wss.on("connection", (ws: Client, req) => {
    ws.alive = true;
    ws.ip = clientIp(req);
    ws.on("pong", () => {
      ws.alive = true;
    });
    ws.on("message", (raw) => {
      if (!allowMessage(ws)) {
        ws.close(1008, "Rate limit exceeded");
        return;
      }
      try {
        handleMessage(ws, raw);
      } catch (err) {
        console.error("Failed to handle message", err);
        send(ws, { type: "error", code: "SERVER_ERROR", message: "Something went wrong." });
      }
    });
    const gone = () => {
      detach(ws);
      unwatch(ws);
    };
    ws.on("close", gone);
    ws.on("error", gone);
  });

  // Drop sockets that stop answering pings (e.g. a phone that lost signal) so they free their room slot.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients as Set<Client>) {
      if (!ws.alive) {
        detach(ws);
        unwatch(ws);
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
    const now = Date.now();
    for (const [ip, entry] of roomAttempts)
      if (now - entry.windowStart >= options.roomAttemptWindowMs) roomAttempts.delete(ip);
  }, options.heartbeatMs);
  wss.on("close", () => clearInterval(heartbeat));

  async function close() {
    clearInterval(heartbeat);
    for (const room of rooms.values()) if (room.cleanup) clearTimeout(room.cleanup);
    rooms.clear();
    watchers.clear();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }

  return { httpServer, close };
}
