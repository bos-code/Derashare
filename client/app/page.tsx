"use client";

import { useEffect, useRef, useState } from "react";
import { ApprovalCard } from "@/components/ApprovalCard";
import { DeviceList } from "@/components/DeviceList";
import { FileDrop } from "@/components/FileDrop";
import { InviteCard } from "@/components/InviteCard";
import { JoinPanel } from "@/components/JoinPanel";
import { ReceivedText } from "@/components/ReceivedText";
import { Sidebar } from "@/components/Sidebar";
import { TextHistory } from "@/components/TextHistory";
import { TextShare } from "@/components/TextShare";
import { TransferList } from "@/components/TransferList";
import { useDeviceLink } from "@/hooks/useDeviceLink";
import { useDevices } from "@/hooks/useDevices";
import { useNotify } from "@/hooks/useNotify";
import { useShareInbox } from "@/hooks/useShareInbox";
import { useTheme } from "@/hooks/useTheme";

export default function Home() {
  const [error, setError] = useState("");
  const { dark, toggleTheme } = useTheme();
  const { toast, notify, enableNotifications } = useNotify();
  const link = useDeviceLink({ notify, onError: setError });
  const { status, room, code, peerConnected, phase } = link;
  const paired = useDevices(!room && status === "idle", link.connectDevice);
  // Text and files handed over by the OS share sheet, or pasted or dropped on the page.
  const sharedText = useShareInbox(link.sendFiles, notify);

  // Opening a join link (/#room=123456&k=…, e.g. from the QR code) joins that room straight away.
  const linkRef = useRef(link);
  linkRef.current = link;
  const autoJoined = useRef(false);
  useEffect(() => {
    if (!window.isSecureContext) {
      setError("Dera Share needs HTTPS to encrypt your data. Open it over https://.");
      return;
    }
    const followLink = () => {
      const hash = new URLSearchParams(window.location.hash.slice(1));
      const query = new URLSearchParams(window.location.search);
      const joinCode = hash.get("room") ?? query.get("room");
      if (!joinCode) return;
      window.history.replaceState(null, "", window.location.pathname);
      if (linkRef.current.room) setError("Leave this room before opening another join link.");
      else if (/^\d{6}$/.test(joinCode))
        void linkRef.current.join(joinCode, hash.get("k") ?? undefined);
      else setError("That join link is invalid. Enter the 6-digit room code instead.");
    };
    if (!autoJoined.current) {
      autoJoined.current = true;
      followLink();
    }
    // A link opened in a tab that is already on this page only changes the fragment.
    window.addEventListener("hashchange", followLink);
    return () => window.removeEventListener("hashchange", followLink);
  }, []);
  const busy = status === "connecting" || status === "reconnecting";
  const ready = phase === "ready";

  const headline = !peerConnected
    ? "Waiting for other device"
    : link.rtcReady
      ? `Device linked · Files ready${link.route ? ` · ${link.route}` : ""}`
      : !ready
        ? "Securing connection…"
        : link.rtcFailed
          ? "Device linked · Files unavailable"
          : "Device linked · Preparing files…";

  const transferList = (
    <TransferList
      transfers={link.transfers}
      onClear={link.clearTransfers}
      onCancel={link.cancelTransfer}
    />
  );

  return (
    <main className="appShell">
      <Sidebar
        status={status}
        room={room}
        code={code}
        peerConnected={peerConnected}
        approved={ready || link.rtcReady}
        rtcReady={link.rtcReady}
        rtcFailed={link.rtcFailed}
        route={link.route}
        dark={dark}
        onToggleTheme={toggleTheme}
        onEnableNotifications={enableNotifications}
        onLeave={link.leave}
      />
      <section className="content">
        <div className="contentBox">
          <header>
            <div>
              <h1>{room ? "Share" : "Connect your devices"}</h1>
              <p>
                {room
                  ? "Send text or any file directly to the connected device."
                  : "Create a temporary room or join one from another device."}
              </p>
            </div>
          </header>
          {!room ? (
            <div className="setup">
              <DeviceList
                devices={paired.devices}
                online={paired.online}
                onConnect={link.connectDevice}
                onRename={paired.rename}
                onForget={paired.forget}
              />
              <JoinPanel
                status={status}
                busy={busy}
                onCreate={link.create}
                onJoin={link.join}
                onError={setError}
              />
              {transferList}
            </div>
          ) : (
            <div className="workspace">
              <div className="mobileRoom">
                <span className={`dot ${status}`} />
                <strong>{headline}</strong>
                <span>{code}</span>
              </div>
              <ApprovalCard
                phase={phase}
                approval={link.approval}
                onApprove={link.approve}
                onDeny={link.deny}
              />
              {link.rememberRequest && (
                <div className="approval">
                  <strong>Remember {link.rememberRequest.name}?</strong>
                  <span>Next time you can connect without a code.</span>
                  <div className="approvalActions">
                    <button className="primary" onClick={() => link.answerRemember(true)}>
                      Remember
                    </button>
                    <button className="secondary" onClick={() => link.answerRemember(false)}>
                      Not now
                    </button>
                  </div>
                </div>
              )}
              {link.canRemember && !link.rememberRequest && (
                <button className="secondary remember" onClick={link.remember}>
                  Remember this device
                </button>
              )}
              {!peerConnected && code && (
                <InviteCard room={code} secret={link.linkSecret} onError={setError} />
              )}
              {!peerConnected && !code && (
                <p>Waiting for your other device. Open Dera Share on it.</p>
              )}
              <TextShare
                initialDraft={sharedText}
                canSend={status === "connected"}
                onSend={link.sendText}
                onError={setError}
              />
              <div className="sectionLine">
                <span>FILE TRANSFER</span>
              </div>
              <FileDrop
                rtcReady={link.rtcReady}
                rtcFailed={link.rtcFailed}
                onFiles={link.sendFiles}
              />
              {transferList}
              <ReceivedText text={link.received} onError={setError} />
              <TextHistory entries={link.history} onError={setError} />
            </div>
          )}
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          {toast && <div className="toast">{toast}</div>}
        </div>
      </section>
    </main>
  );
}
