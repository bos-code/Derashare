// A tiny key-value store in IndexedDB. public/sw.js uses the same database for shared files.
const open = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("dera", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("kv");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

async function run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("kv", mode);
      const request = op(tx.objectStore("kv"));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const dbGet = <T>(key: string) =>
  run<T | undefined>("readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
export const dbSet = (key: string, value: unknown) => run("readwrite", (s) => s.put(value, key));
export const dbDelete = (key: string) => run("readwrite", (s) => s.delete(key));
