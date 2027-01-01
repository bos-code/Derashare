// Only job: receive content from the phone's Share menu. Nothing is cached, so the app is always
// the latest version.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// Same database as lib/db.ts.
const save = (value) =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open("dera", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, "inbox");
      tx.oncomplete = () => resolve(db.close());
      tx.onerror = () => reject(tx.error);
    };
  });

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "POST" || url.pathname !== "/share-target") return;
  event.respondWith(
    (async () => {
      try {
        const form = await event.request.formData();
        const text = ["title", "text", "url"]
          .map((key) => form.get(key))
          .filter(Boolean)
          .join("\n");
        const files = form.getAll("files").filter((f) => typeof f !== "string");
        await save({ text, files });
      } catch {}
      return Response.redirect("/?shared=1", 303);
    })(),
  );
});
