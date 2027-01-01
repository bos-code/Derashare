// Devices the user chose to remember. Only this browser holds the secret; it is stored as a
// non-extractable key, so it can be used but not read back out.
import { randomBytes, toBase64, utf8, type Bytes } from "./bytes.ts";
import { dbGet, dbSet } from "./db.ts";
import { meetingId, pairingKey, type PairingKey } from "./secure.ts";

export type Device = {
  id: string; // meeting ID on the server
  name: string;
  secret: CryptoKey;
  addedAt: number;
};

const KEY = "devices";

export const newDeviceSecret = () => toBase64(randomBytes(32));

export const listDevices = async () => (await dbGet<Device[]>(KEY)) ?? [];

async function bytesOf(secret: CryptoKey): Promise<Bytes> {
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8("dera device") },
      secret,
      256,
    ),
  );
}

export async function deviceKey(device: Device): Promise<PairingKey> {
  return pairingKey("device", await bytesOf(device.secret));
}

export async function saveDevice(name: string, secretBytes: Bytes) {
  const secret = await crypto.subtle.importKey("raw", secretBytes, "HKDF", false, ["deriveBits"]);
  const device: Device = {
    id: await meetingId(await bytesOf(secret)),
    name: name.slice(0, 60),
    secret,
    addedAt: Date.now(),
  };
  const others = (await listDevices()).filter((d) => d.id !== device.id);
  await dbSet(KEY, [device, ...others].slice(0, 20));
  return device;
}

export async function renameDevice(id: string, name: string) {
  const list = await listDevices();
  await dbSet(
    KEY,
    list.map((d) => (d.id === id ? { ...d, name: name.slice(0, 60) } : d)),
  );
}

export async function forgetDevice(id: string) {
  await dbSet(
    KEY,
    (await listDevices()).filter((d) => d.id !== id),
  );
}

export function thisDeviceName() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows PC"
            : /Linux/.test(ua)
              ? "Linux PC"
              : "Device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  return `${os} · ${browser}`;
}
