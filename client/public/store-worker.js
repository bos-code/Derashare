// Writes incoming files to the origin private file system. See lib/store.ts.
const EXPIRY_MS = 24 * 60 * 60 * 1000;
let current = null; // { key, handle, access, at }

const directory = async () => {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("incoming", { create: true });
};

function close() {
  if (!current) return;
  current.access?.close();
  current = null;
}

const ops = {
  // Fails where OPFS is unavailable (some private modes), and clears out abandoned partial files.
  async probe() {
    const dir = await directory();
    // A unique name: another open tab may hold its own probe.
    const name = `probe-${crypto.randomUUID()}`;
    const test = await dir.getFileHandle(name, { create: true });
    (await test.createSyncAccessHandle()).close();
    await dir.removeEntry(name);
    for await (const [name, handle] of dir.entries()) {
      try {
        const file = await handle.getFile();
        if (Date.now() - file.lastModified > EXPIRY_MS) await dir.removeEntry(name);
      } catch {}
    }
  },
  async open({ key, size }) {
    close();
    const handle = await (await directory()).getFileHandle(key, { create: true });
    // A finished copy may still be on screen, and can't be reopened for writing unless needed.
    const have = (await handle.getFile()).size;
    if (have === size) {
      current = { key, handle, access: null, at: have };
      return have;
    }
    const access = await handle.createSyncAccessHandle();
    if (have > size) access.truncate(0);
    current = { key, handle, access, at: have > size ? 0 : have };
    return current.at;
  },
  async write({ data }) {
    const written = current.access.write(data, { at: current.at });
    if (written !== data.byteLength) throw new Error("Out of space");
    current.at += written;
  },
  async finish() {
    const { handle, access } = current;
    access?.flush();
    close();
    return handle.getFile();
  },
  async close() {
    close();
  },
  async remove({ key }) {
    if (current?.key === key) close();
    try {
      await (await directory()).removeEntry(key);
    } catch {}
  },
};

// One operation at a time, in the order they were asked for.
let queue = Promise.resolve();
onmessage = (e) => {
  const { call, op } = e.data;
  queue = queue.then(async () => {
    try {
      postMessage({ call, result: await ops[op](e.data) });
    } catch (err) {
      postMessage({ call, error: String(err?.message || err) });
    }
  });
};
