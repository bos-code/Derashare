import type { Approval, Phase } from "@/hooks/useDeviceLink";

type Props = {
  phase: Phase;
  approval: Approval | null;
  onApprove: () => void;
  onDeny: () => void;
};

export function ApprovalCard({ phase, approval, onApprove, onDeny }: Props) {
  if (!approval || (phase !== "approving" && phase !== "waiting")) return null;
  const compare = approval.mode === "code";

  return (
    <div className="approval" role="dialog" aria-label="Approve connection">
      <strong>{compare ? "Do both screens show this code?" : "Allow this device?"}</strong>
      {compare ? (
        <b className="sas">{approval.code}</b>
      ) : (
        <span>A device opened your join link.</span>
      )}
      {compare && <span>If they differ, someone may be in between. Don’t continue.</span>}
      {phase === "waiting" ? (
        <span>Waiting for the other device…</span>
      ) : (
        <div className="approvalActions">
          <button className="primary" onClick={onApprove}>
            {compare ? "Codes match" : "Allow"}
          </button>
          <button className="secondary" onClick={onDeny}>
            {compare ? "They differ" : "Deny"}
          </button>
        </div>
      )}
    </div>
  );
}
