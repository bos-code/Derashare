import { useEffect, useRef, useState } from "react";
import type { Transfer } from "@/lib/files";
import { createStore, type FileStore } from "@/lib/store";
import { TransferEngine } from "@/lib/transfer";

type Options = { notify: (message: string) => void; onError: (message: string) => void };

// Storage is picked on first use, which only happens in the browser.
function lazyStore(): FileStore & { prepare: () => void } {
  let real: Promise<FileStore> | null = null;
  const store = () => (real ??= createStore());
  return {
    prepare: () => void store(),
    open: async (key, size) => (await store()).open(key, size),
    write: async (data) => (await store()).write(data),
    finish: async () => (await store()).finish(),
    close: async () => (await store()).close(),
    remove: async (key) => (await store()).remove(key),
  };
}

// The file queue and received files. It outlives any one connection, so transfers can resume.
export function useTransfers(options: Options) {
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [store] = useState(lazyStore);
  // Starting the store also deletes received files left over from more than a day ago.
  useEffect(() => store.prepare(), [store]);
  const [engine] = useState(
    () =>
      new TransferEngine({
        store,
        onChange: setTransfers,
        onReceived: (name) => optionsRef.current.notify(`${name} received`),
        onSent: (name) => optionsRef.current.notify(`${name} sent`),
        onError: (message) => optionsRef.current.onError(message),
      }),
  );

  // Keep the screen awake while bytes are moving: a locked phone suspends the page.
  const busy = transfers.some((t) => t.status === "active" || t.status === "confirming");
  useEffect(() => {
    if (!busy || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let done = false;
    const request = () =>
      document.visibilityState === "visible" &&
      navigator.wakeLock.request("screen").then(
        (l) => (done ? void l.release() : void (lock = l)),
        () => {},
      );
    void request();
    document.addEventListener("visibilitychange", request);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", request);
      void lock?.release();
    };
  }, [busy]);

  return { engine, transfers };
}
