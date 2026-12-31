// Where incoming files are written. The browser's private file system (OPFS) keeps them out of
// memory and lets a transfer resume after a reload; memory is the fallback.
export type FileStore = {
  // Starts or continues a file, returning how many bytes are already there.
  open: (key: string, size: number) => Promise<number>;
  write: (data: ArrayBuffer) => Promise<void>;
  // The complete file. The stored copy stays until remove().
  finish: () => Promise<Blob>;
  // Releases the current file, keeping what has been written.
  close: () => Promise<void>;
  remove: (key: string) => Promise<void>;
};

export class MemoryStore implements FileStore {
  private files = new Map<string, ArrayBuffer[]>();
  private current: ArrayBuffer[] = [];

  async open(key: string, size: number) {
    let parts = this.files.get(key) ?? [];
    let have = parts.reduce((n, p) => n + p.byteLength, 0);
    if (have > size) [parts, have] = [[], 0];
    this.files.set(key, parts);
    this.current = parts;
    return have;
  }
  async write(data: ArrayBuffer) {
    this.current.push(data);
  }
  async finish() {
    return new Blob(this.current);
  }
  async close() {}
  async remove(key: string) {
    this.files.delete(key);
  }
}

// Talks to public/store-worker.js: OPFS synchronous writes only work inside a worker, and are the
// form of OPFS writing that Safari supports.
class WorkerStore implements FileStore {
  private worker: Worker;
  private calls = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private next = 0;

  constructor(worker: Worker) {
    this.worker = worker;
    worker.onmessage = (e) => {
      const call = this.calls.get(e.data.call);
      this.calls.delete(e.data.call);
      if (e.data.error) call?.reject(new Error(e.data.error));
      else call?.resolve(e.data.result as never);
    };
  }

  private call<T>(op: string, args: object = {}, transfer: Transferable[] = []) {
    return new Promise<T>((resolve, reject) => {
      const call = ++this.next;
      this.calls.set(call, { resolve, reject });
      this.worker.postMessage({ call, op, ...args }, transfer);
    });
  }

  probe() {
    return this.call<void>("probe");
  }
  async open(key: string, size: number) {
    const estimate = await navigator.storage.estimate?.();
    const have = await this.call<number>("open", { key, size });
    if (estimate?.quota && size - have > estimate.quota - (estimate.usage ?? 0))
      throw new Error("Not enough free space on the other device");
    return have;
  }
  write(data: ArrayBuffer) {
    return this.call<void>("write", { data }, [data]);
  }
  finish() {
    return this.call<File>("finish");
  }
  close() {
    return this.call<void>("close");
  }
  remove(key: string) {
    return this.call<void>("remove", { key });
  }
}

export async function createStore(): Promise<FileStore> {
  try {
    const store = new WorkerStore(new Worker("/store-worker.js"));
    await store.probe();
    return store;
  } catch {
    return new MemoryStore();
  }
}
