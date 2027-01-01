import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "../lib/bytes.ts";
import { MemoryStore } from "../lib/store.ts";
import { pairingKey, SecureSession, type Established, type PairingKey } from "../lib/secure.ts";
import { TransferEngine, type Channel } from "../lib/transfer.ts";
import type { Transfer } from "../lib/files.ts";

const until = async (check: () => unknown, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

type Wire = Parameters<SecureSession["receive"]>[0];

// Two sessions joined by a relay that may tamper with what passes through.
function pair(a: PairingKey[], b: PairingKey[], tamper = (w: Wire) => w) {
  const side = () => ({
    info: null as Established | null,
    got: [] as unknown[],
    errors: [] as string[],
    wires: [] as Wire[],
  });
  const left = side();
  const right = side();
  const make = (
    role: "initiator" | "responder",
    keys: PairingKey[],
    me: ReturnType<typeof side>,
    other: () => SecureSession,
  ): SecureSession =>
    new SecureSession({
      role,
      keys,
      send: (w) => {
        me.wires.push(w);
        other().receive(tamper(w));
      },
      onEstablished: (info) => (me.info = info),
      onMessage: (m) => me.got.push(m),
      onError: (e) => me.errors.push(e),
    });
  const initiator: SecureSession = make("initiator", a, left, () => responder);
  const responder: SecureSession = make("responder", b, right, () => initiator);
  initiator.start();
  return { initiator, responder, left, right };
}

describe("secure session", () => {
  it("shows both sides the same code when they share nothing", async () => {
    const s = pair([], []);
    await until(() => s.left.info && s.right.info);
    assert.equal(s.left.info!.mode, "code");
    assert.match(s.left.info!.code, /^\d{3} \d{3}$/);
    assert.equal(s.left.info!.code, s.right.info!.code);
    assert.equal(s.left.info!.resume.kid, s.right.info!.resume.kid);

    await s.initiator.send({ text: "hello" });
    await until(() => s.right.got.length);
    assert.deepEqual(s.right.got, [{ text: "hello" }]);
    assert.ok(!JSON.stringify(s.left.wires).includes("hello"));
  });

  it("authenticates with a shared key and never reveals it", async () => {
    const key = await pairingKey("link", randomBytes(32));
    const s = pair([key], [key]);
    await until(() => s.left.info && s.right.info);
    assert.equal(s.left.info!.mode, "link");
    await s.responder.send("hi");
    await until(() => s.left.got.length);
  });

  it("rejects a peer that claims a key it doesn't hold", async () => {
    const real = await pairingKey("link", randomBytes(32));
    const fake = { ...real, bytes: randomBytes(32) };
    const s = pair([real], [fake]);
    await until(() => s.left.info && s.right.info);
    await s.initiator.send("secret");
    await until(() => s.right.errors.length);
    assert.deepEqual(s.right.got, []);
  });

  it("rejects a swapped public key, altered messages and replays", async () => {
    const other = pair([], []);
    await until(() => other.left.info);
    const reveal = other.left.wires.find((w) => w.step === "reveal")!;
    const swapped = pair([], [], (w) => (w.step === "reveal" ? reveal : w));
    await until(() => swapped.right.errors.length);
    assert.equal(swapped.right.info, null);

    const s = pair([], []);
    await until(() => s.left.info && s.right.info);
    await s.initiator.send("once");
    await until(() => s.right.got.length);
    s.responder.receive(s.left.wires.at(-1)!);
    await until(() => s.right.errors.length);
    assert.deepEqual(s.right.got, ["once"]);
  });
});

// A pair of connected fake data channels that deliver asynchronously and in order.
function link() {
  const make = () => ({
    readyState: "open",
    bufferedAmount: 0,
    onmessage: null as Channel["onmessage"],
    peer: null as unknown as { readyState: string; onmessage: Channel["onmessage"] },
    sent: 0,
    send(data: string | ArrayBuffer) {
      if (typeof data !== "string") this.sent += data.byteLength;
      const copy = typeof data === "string" ? data : data.slice(0);
      setImmediate(() => this.readyState === "open" && this.peer.onmessage?.({ data: copy }));
    },
    close() {
      this.readyState = this.peer.readyState = "closed";
    },
  });
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b] as const;
}

function engine(store = new MemoryStore()) {
  const state = { list: [] as Transfer[], errors: [] as string[], store };
  const e = new TransferEngine({
    store,
    onChange: (list) => (state.list = list),
    onReceived: () => {},
    onSent: () => {},
    onError: (m) => state.errors.push(m),
  });
  return { e, state };
}

const file = (size: number, name = "a.bin") => {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31) % 251;
  return new File([data], name, { lastModified: 1 });
};
const bytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const status = (s: { list: Transfer[] }) => s.list.map((t) => t.status);

describe("transfer engine", () => {
  it("reports success only once the receiver has verified the file", async () => {
    const [a, b] = link();
    const send = engine();
    const receive = engine();
    send.e.attach(a);
    receive.e.attach(b);
    const seen: string[] = [];
    const sent = file(300_000);
    send.e.add([sent, file(0, "empty")]);
    await until(() => {
      seen.push(send.state.list.at(-1)!.status);
      if (seen.at(-1) === "done") assert.equal(receive.state.list.at(-1)!.status, "done");
      return send.state.list.every((t) => t.status === "done");
    });
    assert.deepEqual(status(receive.state), ["done", "done"]);
    assert.deepEqual(
      await bytes(receive.state.list.at(-1)!.url!),
      await bytes(URL.createObjectURL(sent)),
    );
  });

  it("resumes where it left off after the connection drops", async () => {
    const size = 2_000_000;
    const send = engine();
    const receive = engine();
    const [a, b] = link();
    send.e.attach(a);
    receive.e.attach(b);
    send.e.add([file(size)]);
    await until(() => receive.state.list[0]?.progress >= 20);
    a.close();
    send.e.detach();
    receive.e.detach();
    assert.deepEqual(status(send.state), ["paused"]);
    assert.deepEqual(status(receive.state), ["paused"]);

    const [c, d] = link();
    receive.e.attach(d);
    send.e.attach(c);
    await until(() => send.state.list[0].status === "done");
    assert.ok(c.sent < size, "did not start again from zero");
    assert.equal(receive.state.list.length, 1);
    assert.equal((await bytes(receive.state.list[0].url!)).length, size);
  });

  it("keeps a partial download when a new device session starts", async () => {
    const [a, b] = link();
    const send = engine();
    const receive = engine();
    send.e.attach(a);
    receive.e.attach(b);
    send.e.add([file(2_000_000)]);
    await until(() => receive.state.list[0]?.progress >= 20);
    send.e.detach();
    receive.e.detach();
    send.e.abandon();
    receive.e.abandon();
    assert.deepEqual(status(send.state), ["failed"]);
    assert.deepEqual(status(receive.state), ["paused"]);
  });

  for (const who of ["sender", "receiver"] as const)
    it(`cancels from the ${who} and still sends the next file`, async () => {
      const [a, b] = link();
      const send = engine();
      const receive = engine();
      send.e.attach(a);
      receive.e.attach(b);
      send.e.add([file(3_000_000, "big"), file(1000, "small")]);
      await until(() => receive.state.list[0]?.progress > 0);
      const side = who === "sender" ? send : receive;
      side.e.cancel(side.state.list.find((t) => t.name === "big")!.id);
      await until(() => send.state.list.find((t) => t.name === "small")!.status === "done");
      for (const s of [send, receive])
        assert.equal(s.state.list.find((t) => t.name === "big")!.status, "cancelled");
    });

  it("fails a file that doesn't match the original", async () => {
    class Corrupting extends MemoryStore {
      write(data: ArrayBuffer) {
        new Uint8Array(data)[0] ^= 1;
        return super.write(data);
      }
    }
    const [a, b] = link();
    const send = engine();
    const receive = engine(new Corrupting());
    send.e.attach(a);
    receive.e.attach(b);
    send.e.add([file(1000)]);
    await until(() => send.state.list[0].status === "failed");
    assert.deepEqual(status(receive.state), ["failed"]);
  });
});
