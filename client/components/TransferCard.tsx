import { formatBytes, isPreviewable, type Transfer } from "@/lib/files";

function statusText(t: Transfer) {
  if (t.status === "queued") return "Waiting";
  if (t.status === "confirming") return "Confirming…";
  if (t.status === "paused") return `Paused at ${t.progress}% · resumes when reconnected`;
  if (t.status === "cancelled") return "Cancelled";
  if (t.status === "failed") return t.note ? `Failed · ${t.note}` : "Failed";
  if (t.status === "done") return t.direction === "send" ? "Sent" : "Received";
  return `${t.progress}%`;
}

type Props = { transfer: Transfer; onCancel: (id: string) => void };

export function TransferCard({ transfer, onCancel }: Props) {
  const preview = isPreviewable(transfer);
  const open = !["done", "failed", "cancelled"].includes(transfer.status);

  return (
    <div className={`transfer ${transfer.status}`}>
      {preview && (
        <div className="imagePreview">
          {/* next/image can't optimise a local blob: URL, so a plain <img> is intended. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={transfer.url} alt={transfer.name} />
        </div>
      )}
      <div className="transferMeta">
        <strong>
          {transfer.direction === "send" ? "↑" : "↓"} {transfer.name}
        </strong>
        <span>
          {formatBytes(transfer.size)} · {statusText(transfer)}
        </span>
      </div>
      {open && (
        <div className="progress">
          <i style={{ width: `${transfer.progress}%` }} />
        </div>
      )}
      {open && (
        <div className="transferActions">
          <button onClick={() => onCancel(transfer.id)}>Cancel</button>
        </div>
      )}
      {transfer.url && (
        <div className="transferActions">
          {preview && (
            <a href={transfer.url} target="_blank" rel="noreferrer">
              Open preview
            </a>
          )}
          <a href={transfer.url} download={transfer.name}>
            Download
          </a>
        </div>
      )}
    </div>
  );
}
