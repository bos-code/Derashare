// End-to-end encryption between the two devices. Everything here travels through the server, which
// is assumed to be able to read, drop, reorder and replace messages.
//
// Each session does a fresh ECDH exchange. It is authenticated in one of two ways:
//  - a secret both devices already hold (QR link, remembered device, or an earlier session), mixed
//    into the key derivation so that someone in the middle can't compute the keys; or
//  - a 6-digit code the people compare. The initiator commits to its key before seeing the other
//    one, so someone in the middle gets a single one-in-a-million guess per attempt.
import { concat, fromBase64, randomBytes, sha256, toBase64, utf8, type Bytes } from "./bytes.ts";

export type KeyKind = "resume" | "device" | "link";
export type PairingKey = { kind: KeyKind; kid: string; bytes: Bytes };

export type Wire =
  | { step: "commit"; commit: string }
  | { step: "pub"; pub: string; nonce: string; kids: string[] }
  | { step: "reveal"; pub: string; nonce: string; kid: string | null }
  | { step: "msg"; iv: string; ct: string };

export type Established = {
  // How the other device was authenticated. "code" means people still have to compare it.
  mode: KeyKind | "code";
  code: string;
  // Lets the same two pages reconnect without asking again.
  resume: PairingKey;
};

export async function pairingKey(kind: KeyKind, bytes: Bytes): Promise<PairingKey> {
  const kid = toBase64((await sha256(concat(utf8("dera kid"), bytes))).subarray(0, 12));
  return { kind, kid, bytes };
}

// Where two devices that share a secret meet on the server. Reveals nothing about the secret.
export async function meetingId(bytes: Bytes) {
  return toBase64(await sha256(concat(utf8("dera meet"), bytes)));
}

type Options = {
  role: "initiator" | "responder";
  // Secrets this device holds, most preferred first.
  keys: PairingKey[];
  send: (wire: Wire) => void;
  onEstablished: (info: Established) => void;
  onMessage: (message: unknown) => void;
  onError: (reason: string) => void;
};

type Pub = { pub: string; nonce: string };

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;

const commitTo = async (p: Pub) =>
  toBase64(await sha256(concat(fromBase64(p.pub), fromBase64(p.nonce))));

export class SecureSession {
  private options: Options;
  private pair?: CryptoKeyPair;
  private mine?: Pub;
  private theirs?: Pub;
  private commit = "";
  private sendKey?: CryptoKey;
  private receiveKey?: CryptoKey;
  private sendSeq = 0;
  private receiveSeq = 0;
  private closed = false;
  // Incoming and outgoing work is queued so async crypto can't reorder messages.
  private inbox: Promise<void> = Promise.resolve();
  private outbox: Promise<void> = Promise.resolve();

  constructor(options: Options) {
    this.options = options;
  }

  close() {
    this.closed = true;
  }

  start() {
    this.queue(async () => {
      if (this.options.role !== "initiator") return;
      this.commit = await commitTo(await this.makePub());
      this.emit({ step: "commit", commit: this.commit });
    });
  }

  receive(wire: Wire) {
    this.queue(() => this.handle(wire));
  }

  send(message: unknown) {
    this.outbox = this.outbox
      .then(async () => {
        if (this.closed || !this.sendKey) return;
        const iv = randomBytes(12);
        const plain = utf8(JSON.stringify({ n: ++this.sendSeq, m: message }));
        const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.sendKey, plain);
        this.emit({ step: "msg", iv: toBase64(iv), ct: toBase64(new Uint8Array(ct)) });
      })
      .catch(() => this.fail("Could not encrypt a message."));
    return this.outbox;
  }

  // Resolves once everything received so far has been processed (used by tests).
  idle() {
    return this.inbox.then(() => this.outbox);
  }

  private queue(task: () => Promise<void>) {
    this.inbox = this.inbox
      .then(() => (this.closed ? undefined : task()))
      .catch(() => this.fail("The secure connection could not be verified."));
  }

  private emit(wire: Wire) {
    if (!this.closed) this.options.send(wire);
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.options.onError(reason);
  }

  private async makePub(): Promise<Pub> {
    this.pair = await crypto.subtle.generateKey(CURVE, false, ["deriveBits"]);
    const raw = await crypto.subtle.exportKey("raw", this.pair.publicKey);
    this.mine = { pub: toBase64(new Uint8Array(raw)), nonce: toBase64(randomBytes(16)) };
    return this.mine;
  }

  private async handle(wire: Wire) {
    const { role, keys } = this.options;
    if (wire.step === "commit" && role === "responder" && !this.commit) {
      this.commit = wire.commit;
      const mine = await this.makePub();
      this.emit({ step: "pub", ...mine, kids: keys.map((k) => k.kid) });
    } else if (wire.step === "pub" && role === "initiator" && this.mine && !this.theirs) {
      this.theirs = { pub: wire.pub, nonce: wire.nonce };
      const key = keys.find((k) => wire.kids.includes(k.kid)) ?? null;
      this.emit({ step: "reveal", ...this.mine, kid: key?.kid ?? null });
      await this.derive(this.mine, this.theirs, key);
    } else if (wire.step === "reveal" && role === "responder" && this.mine && !this.theirs) {
      this.theirs = { pub: wire.pub, nonce: wire.nonce };
      if ((await commitTo(this.theirs)) !== this.commit) throw new Error("commitment mismatch");
      const key = wire.kid === null ? null : keys.find((k) => k.kid === wire.kid);
      if (key === undefined) throw new Error("unknown key");
      await this.derive(this.theirs, this.mine, key);
    } else if (wire.step === "msg" && this.receiveKey) {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(wire.iv) },
        this.receiveKey,
        fromBase64(wire.ct),
      );
      const { n, m } = JSON.parse(new TextDecoder().decode(plain));
      // Sequence numbers only go up, so replayed or reordered messages are refused.
      if (n <= this.receiveSeq) throw new Error("replayed message");
      this.receiveSeq = n;
      this.options.onMessage(m);
    }
  }

  private async derive(initiator: Pub, responder: Pub, key: PairingKey | null) {
    const peer = await crypto.subtle.importKey(
      "raw",
      fromBase64(this.theirs!.pub),
      CURVE,
      false,
      [],
    );
    const shared = await crypto.subtle.deriveBits(
      { name: "ECDH", public: peer },
      this.pair!.privateKey,
      256,
    );
    const transcript = await sha256(
      utf8(
        JSON.stringify([
          this.commit,
          responder.pub,
          responder.nonce,
          initiator.pub,
          initiator.nonce,
          key?.kid ?? null,
        ]),
      ),
    );
    const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const bits = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: key?.bytes ?? new Uint8Array(32),
          info: transcript,
        },
        ikm,
        8 * (32 + 32 + 32),
      ),
    );
    const aes = (from: number) =>
      crypto.subtle.importKey("raw", bits.slice(from, from + 32), "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]);
    const [toResponder, toInitiator] = [await aes(0), await aes(32)];
    const initiating = this.options.role === "initiator";
    this.sendKey = initiating ? toResponder : toInitiator;
    this.receiveKey = initiating ? toInitiator : toResponder;

    const number = new DataView(transcript.buffer).getUint32(0) % 1_000_000;
    const code = number.toString().padStart(6, "0");
    this.options.onEstablished({
      mode: key?.kind ?? "code",
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
      resume: await pairingKey("resume", bits.slice(64)),
    });
  }
}
