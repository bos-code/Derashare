import type { Transfer } from "@/lib/files";
import { TransferCard } from "./TransferCard";

type Props = {
  transfers: Transfer[];
  onClear: () => void;
  onCancel: (id: string) => void;
};

export function TransferList({ transfers, onClear, onCancel }: Props) {
  if (!transfers.length) return null;
  const finished = transfers.some((t) => ["done", "failed", "cancelled"].includes(t.status));

  return (
    <div className="transferList">
      <div className="transferListHead">
        <span>{transfers.length === 1 ? "1 file" : `${transfers.length} files`}</span>
        {finished && <button onClick={onClear}>Clear finished</button>}
      </div>
      {transfers.map((t) => (
        <TransferCard key={t.id} transfer={t} onCancel={onCancel} />
      ))}
    </div>
  );
}
