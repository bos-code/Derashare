// File transfer over the data channel: offer → accept (with a resume offset) → chunks → end → ack.
// One file is sent at a time, so binary chunks never need labelling. No React in here.
import { digest, fingerprint } from "./digest.ts";
import { CHUNK_SIZE, MAX_FILE_SIZE, safeFileType, type Transfer } from "./files.ts";
import type { FileStore } from "./store.ts";

// The parts of RTCDataChannel the engine uses.
export type Channel = {
  readyState: string;
  bufferedAmount: number;
  send: (data: string | ArrayBuffer) => void;
  close: () => void;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null;
};

type Message =
  | { k: "offer"; id: string; fp: string; name: string; size: number; type: string }
  | { k: "accept"; id: string; offset: number }
  | { k: "end"; id: string; digest: string }
  | { k: "ack"; id: string }
  | { k: "fail"; id: string; reason: string }
  | { k: "cancel"; id: string };

type Options = {
  store: FileStore;
  onChange: (transfers: Transfer[]) => void;
  onReceived: (name: string) => void;
  onSent: (name: string) => void;
  onError: (message: string) => void;
  // How long the other device may go quiet before the channel is dropped.
  stallMs?: number;
};

// Pause sending while this much data is queued in the data channel.
const MAX_BUFFERED = 4 * 1024 * 1024;
// Verifying a large file on a slow phone takes a while.
const ACK_TIMEOUT_MS = 180_000;
const MAX_TRANSFERS = 20;

type Outgoing = { file: File; fp?: string };
type Incoming = {
  id: string;
  fp: string;
  name: string;
  size: number;
  type: string;
  received: number;
};

class Interrupted extends Error {}
class Stopped extends Error {}

const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

export class TransferEngine {
  private options: Options;
  private channel: Channel | null = null;
  private list: Transfer[] = [];
  private files = new Map<string, Outgoing>();
  // Store keys of partial or finished received files, by transfer ID.
  private keys = new Map<string, string>();
  private incoming: Incoming | null = null;
  private inbox: Promise<void> = Promise.resolve();
  private sending: string | null = null;
  private waiter: { id: string; resolve: (m: Message) => void; reject: (e: Error) => void } | null =
    null;

  constructor(options: Options) {
    this.options = options;
  }

  add(files: Iterable<File>) {
    for (const file of files) {
      const id = newId();
      const base = {
        id,
        name: file.name,
        size: file.size,
        progress: 0,
        direction: "send" as const,
        type: file.type,
      };
      if (file.size > MAX_FILE_SIZE) {
        this.insert({ ...base, status: "failed", note: "Larger than 500 MB" });
        this.options.onError(`${file.name} is larger than the 500 MB limit.`);
        continue;
      }
      this.files.set(id, { file });
      this.insert({ ...base, status: "queued" });
    }
    this.pump();
  }

  attach(channel: Channel) {
    this.detach();
    this.channel = channel;
    channel.onmessage = (e) => {
      if (this.channel !== channel) return;
      this.inbox = this.inbox
        .then(() => this.handle(e.data))
        .catch(() => this.options.onError("A file transfer failed."));
    };
    for (const t of this.list)
      if (t.status === "paused" && t.direction === "send") this.patch(t.id, { status: "queued" });
    this.pump();
  }

  // The connection is gone. Unfinished transfers pause, and continue when a new one is attached.
  detach() {
    if (!this.channel) return;
    this.channel.onmessage = null;
    this.channel = null;
    this.waiter?.reject(new Interrupted());
    this.incoming = null;
    this.inbox = this.inbox.then(() => this.options.store.close()).catch(() => {});
    for (const t of this.list)
      if (t.status === "active" || t.status === "confirming" || t.status === "queued")
        this.patch(t.id, { status: "paused" });
  }

  // A different, unverified device connected: don't hand it files meant for the previous one.
  abandon() {
    for (const t of this.list)
      if (t.status === "paused" && t.direction === "send")
        this.stop(t.id, "failed", "Connection changed");
  }

  cancel(id: string) {
    const t = this.list.find((x) => x.id === id);
    if (!t || t.status === "done" || t.status === "cancelled") return;
    this.send({ k: "cancel", id });
    this.stop(id, "cancelled");
  }

  // Forget finished transfers, or everything when leaving.
  clear(everything = false) {
    const keep = everything
      ? []
      : this.list.filter((t) => !["done", "failed", "cancelled"].includes(t.status));
    const dropped = this.list.filter((t) => !keep.includes(t));
    this.list = keep;
    if (everything) {
      this.waiter?.reject(new Stopped());
      this.incoming = null;
    }
    for (const t of dropped) this.release(t);
    this.emit();
  }

  private insert(transfer: Transfer) {
    const next = [transfer, ...this.list];
    this.list = next.slice(0, MAX_TRANSFERS);
    for (const old of next.slice(MAX_TRANSFERS)) this.release(old);
    this.emit();
  }

  private release(t: Transfer) {
    if (t.url) URL.revokeObjectURL(t.url);
    this.files.delete(t.id);
    const key = this.keys.get(t.id);
    this.keys.delete(t.id);
    // The same file sent twice shares one stored copy.
    if (key && ![...this.keys.values()].includes(key))
      void this.options.store.remove(key).catch(() => {});
  }

  private patch(id: string, patch: Partial<Transfer>) {
    this.list = this.list.map((t) => (t.id === id ? { ...t, ...patch } : t));
    this.emit();
  }

  private emit() {
    this.options.onChange(this.list);
  }

  private send(message: Message) {
    if (this.channel?.readyState === "open") this.channel.send(JSON.stringify(message));
  }

  private stop(id: string, status: "cancelled" | "failed", note?: string) {
    this.patch(id, { status, note });
    this.files.delete(id);
    if (this.waiter?.id === id) this.waiter.reject(new Stopped());
    if (this.incoming?.id === id) {
      const { fp } = this.incoming;
      this.incoming = null;
      this.keys.delete(id);
      this.inbox = this.inbox.then(() => this.options.store.remove(fp)).catch(() => {});
    }
  }

  private expect(id: string, ms: number) {
    return new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Interrupted());
        // A silent peer means the connection is no good; closing it starts a fresh one.
        this.channel?.close();
        this.detach();
      }, ms);
      const done = () => {
        clearTimeout(timer);
        this.waiter = null;
      };
      this.waiter = {
        id,
        resolve: (m) => (done(), resolve(m)),
        reject: (e) => (done(), reject(e)),
      };
    });
  }

  private pump() {
    if (this.sending || this.channel?.readyState !== "open") return;
    // Oldest first; new transfers are added at the front.
    const next = [...this.list]
      .reverse()
      .find((t) => t.direction === "send" && t.status === "queued");
    if (!next) return;
    this.sending = next.id;
    void this.run(next.id).finally(() => {
      this.sending = null;
      this.pump();
    });
  }

  private async run(id: string) {
    const item = this.files.get(id);
    const channel = this.channel;
    if (!item || !channel) return;
    const { file } = item;
    const alive = () => {
      const status = this.list.find((t) => t.id === id)?.status;
      if (status === "cancelled" || status === "failed" || !status) throw new Stopped();
      if (this.channel !== channel || channel.readyState !== "open") throw new Interrupted();
    };
    try {
      this.patch(id, { status: "active", note: undefined });
      item.fp ??= await fingerprint(file);
      alive();
      const accepted = this.expect(id, ACK_TIMEOUT_MS);
      this.send({
        k: "offer",
        id,
        fp: item.fp,
        name: file.name,
        size: file.size,
        type: file.type,
      });
      const reply = await accepted;
      if (reply.k !== "accept") return this.refused(id, file.name, reply);

      let offset = Math.min(file.size, Math.max(0, Math.floor(reply.offset) || 0));
      let shown = -1;
      while (offset < file.size) {
        await this.drain(channel, alive);
        const chunk = await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer();
        alive();
        channel.send(chunk);
        offset += chunk.byteLength;
        const progress = Math.min(99, Math.round((offset / file.size) * 100));
        if (progress !== shown) this.patch(id, { progress: (shown = progress) });
      }
      const sum = await digest(file);
      alive();
      this.patch(id, { status: "confirming", progress: 100 });
      const confirmed = this.expect(id, ACK_TIMEOUT_MS);
      this.send({ k: "end", id, digest: sum });
      const answer = await confirmed;
      if (answer.k !== "ack") return this.refused(id, file.name, answer);
      this.patch(id, { status: "done" });
      this.files.delete(id);
      this.options.onSent(file.name);
    } catch (err) {
      // Stopped transfers already have their final status; interrupted ones were paused.
      if (err instanceof Stopped || err instanceof Interrupted) return;
      this.send({ k: "cancel", id });
      this.stop(id, "failed", "Could not read the file");
      this.options.onError(`Could not send ${file.name}.`);
    }
  }

  private refused(id: string, name: string, reply: Message) {
    const reason = reply.k === "fail" ? String(reply.reason).slice(0, 120) : "Unexpected reply";
    this.stop(id, "failed", reason);
    this.options.onError(`${name} was not received: ${reason}.`);
  }

  private async drain(channel: Channel, alive: () => void) {
    const stallMs = this.options.stallMs ?? 30_000;
    let last = channel.bufferedAmount;
    let since = Date.now();
    while (channel.bufferedAmount > MAX_BUFFERED) {
      await new Promise((r) => setTimeout(r, 20));
      alive();
      if (channel.bufferedAmount < last) since = Date.now();
      last = channel.bufferedAmount;
      if (Date.now() - since > stallMs) {
        channel.close();
        this.detach();
        throw new Interrupted();
      }
    }
  }

  private async handle(data: string | ArrayBuffer) {
    if (typeof data !== "string") return this.chunk(data);
    let msg: Message;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof msg?.id !== "string") return;
    if (msg.k === "offer") return this.offer(msg);
    if (msg.k === "end") return this.end(msg);
    if (msg.k === "cancel") {
      const t = this.list.find((x) => x.id === msg.id);
      if (t && t.status !== "done") this.stop(msg.id, "cancelled");
      return;
    }
    // accept, ack and fail all answer the transfer currently being sent.
    if (this.waiter?.id === msg.id) this.waiter.resolve(msg);
  }

  private async offer(msg: Extract<Message, { k: "offer" }>) {
    const { id, fp } = msg;
    const size = Number(msg.size);
    const refuse = (reason: string) => this.send({ k: "fail", id, reason });
    if (!Number.isFinite(size) || size < 0 || size > MAX_FILE_SIZE)
      return refuse("Larger than 500 MB");
    if (typeof fp !== "string" || !/^[\w-]{20,64}$/.test(fp)) return refuse("Invalid file");
    const name = (typeof msg.name === "string" && msg.name.trim() ? msg.name : "file").slice(
      0,
      255,
    );
    const type = safeFileType(name, msg.type);
    let have: number;
    try {
      have = await this.options.store.open(fp, size);
    } catch (err) {
      return refuse(err instanceof Error ? err.message : "Could not save the file");
    }
    const progress = Math.round((have / Math.max(1, size)) * 100);
    // A resumed transfer takes over its paused card instead of adding a second one.
    this.list = this.list.filter(
      (t) => t.id !== id && !(t.status === "paused" && this.keys.get(t.id) === fp),
    );
    this.keys.set(id, fp);
    this.incoming = { id, fp, name, size, type, received: have };
    this.insert({ id, status: "active", name, size, progress, direction: "receive", type });
    this.send({ k: "accept", id, offset: have });
  }

  private async chunk(data: ArrayBuffer) {
    const i = this.incoming;
    if (!i) return;
    if (i.received + data.byteLength > i.size) {
      this.send({ k: "fail", id: i.id, reason: "File was larger than announced" });
      this.stop(i.id, "failed", "Larger than announced");
      return;
    }
    const length = data.byteLength;
    try {
      await this.options.store.write(data);
    } catch {
      this.send({ k: "fail", id: i.id, reason: "The other device ran out of space" });
      this.stop(i.id, "failed", "Could not save");
      return;
    }
    if (this.incoming !== i) return;
    const before = Math.round((i.received / i.size) * 100);
    i.received += length;
    const progress = Math.min(99, Math.round((i.received / i.size) * 100));
    if (progress !== before) this.patch(i.id, { progress });
  }

  private async end(msg: Extract<Message, { k: "end" }>) {
    const i = this.incoming;
    if (!i || i.id !== msg.id) return;
    const reject = (reason: string) => {
      this.send({ k: "fail", id: i.id, reason });
      this.stop(i.id, "failed", reason);
      this.options.onError(`${i.name}: ${reason}. Ask the sender to try again.`);
    };
    if (i.received !== i.size) return reject("Arrived incomplete");
    const file = await this.options.store.finish();
    if ((await digest(file)) !== msg.digest) return reject("Did not match the original");
    if (this.incoming !== i) return;
    this.incoming = null;
    // slice() sets the type without copying the data.
    const url = URL.createObjectURL(file.slice(0, file.size, i.type));
    this.patch(i.id, { status: "done", progress: 100, url });
    this.send({ k: "ack", id: i.id });
    this.options.onReceived(i.name);
  }
}
