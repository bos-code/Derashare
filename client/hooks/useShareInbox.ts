import { useEffect, useRef, useState } from "react";
import { dbDelete, dbGet } from "@/lib/db";
import { MAX_TEXT_LENGTH } from "@/lib/protocol";

type Shared = { text: string; files: File[] };

// Takes in content from the share sheet (via public/sw.js), and files dropped or pasted anywhere on
// the page. Returns shared text for the draft; files go straight to the queue.
export function useShareInbox(
  sendFiles: (files: File[]) => void,
  notify: (message: string) => void,
) {
  const [text, setText] = useState("");
  const ref = useRef({ sendFiles, notify });
  ref.current = { sendFiles, notify };
  const taken = useRef(false);

  useEffect(() => {
    navigator.serviceWorker?.register("/sw.js").catch(() => {});

    const take = async () => {
      const shared = await dbGet<Shared>("inbox");
      if (!shared) return;
      await dbDelete("inbox");
      if (shared.text) setText(shared.text.slice(0, MAX_TEXT_LENGTH));
      if (shared.files.length) {
        ref.current.sendFiles(shared.files);
        ref.current.notify(`${shared.files.length} shared file(s) ready to send`);
      }
    };
    if (taken.current) return;
    taken.current = true;
    if (new URLSearchParams(window.location.search).has("shared"))
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    take().catch(() => {});
  }, []);

  useEffect(() => {
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    const dragover = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      ref.current.sendFiles(Array.from(e.dataTransfer!.files));
    };
    // Screenshots arrive as clipboard files. Pasted text is left to the focused field.
    const paste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      ref.current.sendFiles(files);
    };
    window.addEventListener("dragover", dragover);
    window.addEventListener("drop", drop);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("dragover", dragover);
      window.removeEventListener("drop", drop);
      window.removeEventListener("paste", paste);
    };
  }, []);

  return text;
}
