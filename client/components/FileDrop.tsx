import { useRef } from "react";

type Props = { rtcReady: boolean; rtcFailed: boolean; onFiles: (files: File[]) => void };

export function FileDrop({ rtcReady, rtcFailed, onFiles }: Props) {
  const input = useRef<HTMLInputElement | null>(null);

  return (
    <div className="fileZone" onClick={() => input.current?.click()}>
      <input
        ref={input}
        hidden
        multiple
        type="file"
        onChange={(e) => {
          onFiles(Array.from(e.target.files ?? []));
          e.currentTarget.value = "";
        }}
      />
      <div className="fileIcon">↑</div>
      <strong>
        {rtcReady
          ? "Choose any file"
          : rtcFailed
            ? "File sharing unavailable on this network"
            : "Choose files to send once connected"}
      </strong>
      <span>Or drop or paste them anywhere · up to 500 MB each</span>
    </div>
  );
}
