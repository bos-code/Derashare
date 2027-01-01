import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { WebSocket, type ClientOptions } from "ws";
import { createHmac } from "node:crypto";
import {
  buildIceServers,
  createRealtimeServer,
  defaultOptions,
  type RealtimeOptions,
} from "../src/realtime.js";

type Message = { type: string; [key: string]: unknown };
type TestClient = WebSocket & { messages: Message[]; next: (type?: string) => Promise<Message> };

const servers: Array<() => Promise<void>> = [];
const sockets: WebSocket[] = [];

async function startServer(options: Partial<RealtimeOptions> = {}) {
  const { httpServer, close } = createRealtimeServer(options);
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  servers.push(close);
  const { port } = httpServer.address() as AddressInfo;
  return { url: `ws://127.0.0.1:${port}`, port };
}

// Connects and records every message; `next` waits for the next unread message (optionally of a type).
function connect(url: string, options?: ClientOptions): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options) as TestClient;
    sockets.push(ws);
    ws.messages = [];
    let read = 0;
    const waiters: Array<() => void> = [];
    ws.on("message", (raw) => {
      ws.messages.push(JSON.parse(raw.toString()));
      waiters.splice(0).forEach((w) => w());
    });
    ws.next = (type) =>
      new Promise((res, rej) => {
        const timer = setTimeout(
          () => rej(new Error(`Timed out waiting for ${type ?? "message"}`)),
          2000,
        );
        const check = () => {
          while (read < ws.messages.length) {
            const msg = ws.messages[read++];
            if (!type || msg.type === type) {
              clearTimeout(timer);
              res(msg);
              return;
            }
          }
          waiters.push(check);
        };
        check();
      });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

let devices = 0;
const deviceIds = new WeakMap<WebSocket, string>();
// Fills in the protocol version and a per-socket device ID, as the client does.
const send = (ws: WebSocket, payload: Record<string, unknown>) => {
  if (!deviceIds.has(ws)) deviceIds.set(ws, `device-${++devices}`);
  ws.send(JSON.stringify({ v: 2, device: deviceIds.get(ws), ...payload }));
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function createRoom(url: string) {
  const host = await connect(url);
  send(host, { type: "create" });
  const created = await host.next("created");
  return { host, room: created.room as string };
}

afterEach(() => {
  for (const ws of sockets.splice(0)) ws.terminate();
});
after(async () => {
  await Promise.all(servers.map((close) => close()));
});

describe("realtime server", () => {
  it("answers health checks", async () => {
    const { port } = await startServer();
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.deepEqual(await res.json(), { ok: true, rooms: 0 });
  });

  it("rejects malformed messages without crashing", async () => {
    const { url, port } = await startServer();
    const ws = await connect(url);
    for (const bad of ["null", "[]", "1", '"x"', "{}", '{"type":5}', "not json"]) ws.send(bad);
    for (let i = 0; i < 7; i++) assert.equal((await ws.next()).code, "BAD_JSON");
    send(ws, { type: "nope" });
    assert.equal((await ws.next()).code, "UNKNOWN_TYPE");
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
  });

  it("pairs two devices and relays encrypted messages untouched", async () => {
    const { url } = await startServer();
    const { host, room } = await createRoom(url);
    assert.match(room, /^\d{6}$/);

    const guest = await connect(url);
    send(guest, { type: "join", room });
    const joined = await guest.next("joined");
    assert.equal(joined.peerConnected, true);
    assert.equal("text" in joined, false);
    assert.deepEqual(await host.next("peer"), { type: "peer", connected: true });

    const data = { step: "msg", iv: "aXY=", ct: "Y3Q=" };
    send(guest, { type: "secure", data });
    assert.deepEqual(await host.next("secure"), { type: "secure", data });

    guest.close();
    assert.deepEqual(await host.next("peer"), { type: "peer", connected: false });
  });

  it("tells outdated pages to refresh", async () => {
    const { url } = await startServer();
    const ws = await connect(url);
    ws.send(JSON.stringify({ type: "create" }));
    assert.equal((await ws.next("error")).code, "OLD_CLIENT");
  });

  it("rejects a third device, unknown rooms and malformed codes", async () => {
    const { url } = await startServer();
    const { room } = await createRoom(url);
    const guest = await connect(url);
    send(guest, { type: "join", room });
    await guest.next("joined");

    const third = await connect(url);
    send(third, { type: "join", room });
    assert.equal((await third.next("error")).code, "ROOM_FULL");
    send(third, { type: "join", room: room === "999999" ? "999998" : "999999" });
    assert.equal((await third.next("error")).code, "ROOM_NOT_FOUND");
    send(third, { type: "join", room: "12ab" });
    assert.equal((await third.next("error")).code, "BAD_ROOM");
  });

  it("requires a room before relaying", async () => {
    const { url } = await startServer();
    const ws = await connect(url);
    send(ws, { type: "secure", data: {} });
    assert.equal((await ws.next("error")).code, "NOT_IN_ROOM");
  });

  it("lets a reconnecting page take back its own slot", async () => {
    const { url } = await startServer();
    const { room } = await createRoom(url);
    const guest = await connect(url);
    send(guest, { type: "join", room, device: "same-page" });
    await guest.next("joined");
    const again = await connect(url);
    send(again, { type: "join", room, device: "same-page" });
    assert.equal((await again.next("joined")).peerConnected, true);
  });

  it("lets only the room creator turn a device away", async () => {
    const { url } = await startServer();
    const { host, room } = await createRoom(url);
    const guest = await connect(url);
    send(guest, { type: "join", room });
    await guest.next("joined");

    send(guest, { type: "kick" });
    send(host, { type: "secure", data: 1 });
    await guest.next("secure");

    send(host, { type: "kick" });
    assert.equal((await guest.next("error")).code, "DENIED");
    send(guest, { type: "secure", data: 2 });
    assert.equal((await guest.next("error")).code, "NOT_IN_ROOM");
  });

  it("shows remembered devices as online and invites them", async () => {
    const { url } = await startServer();
    const id = "a".repeat(43);
    const idle = await connect(url);
    send(idle, { type: "watch", ids: [id, "short"] });
    assert.equal((await idle.next("presence")).online, false);

    const caller = await connect(url);
    send(caller, { type: "watch", ids: [id] });
    assert.equal((await caller.next("presence")).online, true);
    assert.equal((await idle.next("presence")).online, true);

    send(caller, { type: "meet", id });
    assert.equal((await caller.next("joined")).peerConnected, false);
    assert.equal((await idle.next("invite")).id, id);
    send(idle, { type: "meet", id });
    assert.equal((await idle.next("joined")).peerConnected, true);
  });

  it("rejects short meeting IDs", async () => {
    const { url } = await startServer();
    const ws = await connect(url);
    send(ws, { type: "meet", id: "123456" });
    assert.equal((await ws.next("error")).code, "BAD_ROOM");
  });

  it("drops devices that stop answering pings", async () => {
    const { url } = await startServer({ heartbeatMs: 50 });
    const { host, room } = await createRoom(url);
    const silent = await connect(url, { autoPong: false });
    send(silent, { type: "join", room });
    await silent.next("joined");
    await host.next("peer");

    assert.deepEqual(await host.next("peer"), { type: "peer", connected: false });
    const replacement = await connect(url);
    send(replacement, { type: "join", room });
    await replacement.next("joined");
  });

  it("rate limits room attempts per IP", async () => {
    const { url } = await startServer({ roomAttemptsPerWindow: 3 });
    const ws = await connect(url);
    for (let i = 0; i < 5; i++) send(ws, { type: "join", room: String(100000 + i) });
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await ws.next("error")).code);
    assert.deepEqual(codes, [
      "ROOM_NOT_FOUND",
      "ROOM_NOT_FOUND",
      "ROOM_NOT_FOUND",
      "RATE_LIMITED",
      "RATE_LIMITED",
    ]);
  });

  it("disconnects a connection that floods messages", async () => {
    const { url } = await startServer({ messagesPerWindow: 10 });
    const ws = await connect(url);
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    for (let i = 0; i < 20; i++) send(ws, { type: "rtc-ice" });
    assert.equal(await closed, 1008);
  });

  it("refuses to create rooms past the cap", async () => {
    const { url } = await startServer({ maxRooms: 1 });
    await createRoom(url);
    const ws = await connect(url);
    send(ws, { type: "create" });
    assert.equal((await ws.next("error")).code, "SERVER_BUSY");
  });

  it("only accepts allowed origins when configured", async () => {
    const { url } = await startServer({ allowedOrigins: ["https://ok.example"] });
    await assert.rejects(connect(url, { origin: "https://evil.example" }), /HTTP 401/);
    await connect(url, { origin: "https://ok.example" });
  });

  it("sends ICE servers with room responses", async () => {
    const { url } = await startServer({
      turnUrls: ["turn:turn.example:3478"],
      turnUsername: "user",
      turnCredential: "pass",
    });
    const host = await connect(url);
    send(host, { type: "create" });
    const created = await host.next("created");
    assert.deepEqual(created.iceServers, [
      { urls: defaultOptions.stunUrls },
      { urls: ["turn:turn.example:3478"], username: "user", credential: "pass" },
    ]);
    const guest = await connect(url);
    send(guest, { type: "join", room: created.room });
    assert.deepEqual((await guest.next("joined")).iceServers, created.iceServers);
  });
});

describe("buildIceServers", () => {
  it("uses only STUN when TURN isn't configured", () => {
    assert.deepEqual(buildIceServers(defaultOptions), [{ urls: defaultOptions.stunUrls }]);
  });

  it("issues expiring HMAC credentials for a shared TURN secret", () => {
    const now = Date.UTC(2026, 0, 1);
    const [, turn] = buildIceServers(
      { ...defaultOptions, turnUrls: ["turn:t.example"], turnSecret: "s3cret", turnTtlSeconds: 60 },
      now,
    );
    const [expiry] = turn.username!.split(":");
    assert.equal(Number(expiry), now / 1000 + 60);
    assert.equal(
      turn.credential,
      createHmac("sha1", "s3cret").update(turn.username!).digest("base64"),
    );
  });
});
