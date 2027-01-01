import { concat, sha256, toBase64, utf8 } from "./bytes.ts";

const BLOCK = 1024 * 1024;
const SAMPLE = 64 * 1024;

// Identifies a file well enough to resume it, without reading all of it. The full digest below is
// what proves the copy is correct.
export async function fingerprint(file: Blob & { name?: string; lastModified?: number }) {
  const parts = [utf8(JSON.stringify([file.name, file.size, file.lastModified]))];
  for (const start of [0, Math.floor(file.size / 2), Math.max(0, file.size - SAMPLE)])
    parts.push(new Uint8Array(await file.slice(start, start + SAMPLE).arrayBuffer()));
  return toBase64(await sha256(concat(...parts)));
}

// SHA-256 over the SHA-256 of each 1 MB block: Web Crypto can't hash incrementally, and this keeps
// memory use flat however large the file is.
export async function digest(file: Blob) {
  const hashes: Uint8Array[] = [];
  for (let start = 0; start < file.size; start += BLOCK)
    hashes.push(await sha256(await file.slice(start, start + BLOCK).arrayBuffer()));
  return toBase64(await sha256(concat(...hashes)));
}
