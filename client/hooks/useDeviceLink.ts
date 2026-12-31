// Puts the pieces together: the room on the server, the encrypted session with the other device,
// the direct connection for files, and who has been approved.
import { useCallback, useRef, useState } from "react";
import { usePeerConnection } from "@/hooks/usePeerConnection";
import { useRoomSocket } from "@/hooks/useRoomSocket";
import { useTextHistory } from "@/hooks/useTextHistory";
import { useTransfers } from "@/hooks/useTransfers";
import { fromBase64, randomBytes, toBase64 } from "@/lib/bytes";
import { deviceKey, newDeviceSecret, saveDevice, thisDeviceName, type Device } from "@/lib/devices";
import type { AppMessage } from "@/lib/protocol";
import {
  meetingId,
  pairingKey,
  SecureSession,
  type Established,
  type PairingKey,
  type Wire,
} from "@/lib/secure";

export type Phase = "none" | "securing" | "approving" | "waiting" | "ready";
export type Approval = { mode: Established["mode"]; code: string; creator: boolean };

type Current = {
  session: SecureSession;
  initiator: boolean;
  info?: Established;
  approved: boolean;
  theyApproved: boolean;
  theirChannelOpen: boolean;
};

type Options = { notify: (message: string) => void; onError: (message: string) => void };

export function useDeviceLink({ notify, onError }: Options) {
  const [phase, setPhase] = useState<Phase>("none");
  const [approval, setApproval] = useState<Approval | null>(null);
  const [linkSecret, setLinkSecret] = useState("");
  const [received, setReceived] = useState("");
  // The other device asking to be remembered.
  const [rememberRequest, setRememberRequest] = useState<{ name: string; secret: string } | null>(
    null,
  );
  const [remembered, setRemembered] = useState(false);

  const history = useTextHistory();
  const { engine, transfers } = useTransfers({ notify, onError });

  const current = useRef<Current | null>(null);
  const creator = useRef(false);
  const keys = useRef<{ resume?: PairingKey; device?: PairingKey; link?: PairingKey }>({});
  const resumeMeeting = useRef("");
  const lastText = useRef<{ id: string; text: string } | null>(null);
  const lastReceived = useRef("");
  const offeredSecret = useRef("");
  const isReady = () => Boolean(current.current?.approved && current.current.theyApproved);

  const sendApp = useCallback(
    (message: AppMessage) => current.current?.session.send(message) ?? Promise.resolve(),
    [],
  );

  const endSession = useCallback(() => {
    current.current?.session.close();
    current.current = null;
    setPhase("none");
    setApproval(null);
    setRememberRequest(null);
  }, []);

  const socket = useRoomSocket({
    // The device already in the room starts the key exchange.
    onPeer: (connected) => (connected ? startSession(true) : endSession()),
    onSecure: (wire) => handleWire(wire),
    onDisconnect: endSession,
    onLeave: () => {
      endSession();
      peer.close();
      engine.clear(true);
      history.clear();
      keys.current = {};
      creator.current = false;
      resumeMeeting.current = "";
      lastText.current = null;
      lastReceived.current = "";
      offeredSecret.current = "";
      setReceived("");
      setLinkSecret("");
      setRemembered(false);
    },
    onError,
    fallback: () => (resumeMeeting.current ? { type: "meet", id: resumeMeeting.current } : null),
  });

  const peer = usePeerConnection({
    iceServers: socket.iceServers,
    sendSignal: sendApp,
    onOpen: (channel) => engine.attach(channel as never),
    onClosed: () => engine.detach(),
    canRetry: isReady,
    onError,
  });

  // The other device left on purpose: nothing of this pairing should carry over to the next one.
  const peerLeft = () => {
    peer.close();
    engine.detach();
    engine.abandon();
    keys.current.resume = undefined;
    resumeMeeting.current = "";
    lastText.current = null;
    setRemembered(false);
    endSession();
  };

  const maybeReady = () => {
    const c = current.current;
    if (!c?.info || !c.approved) return;
    if (!c.theyApproved) {
      setPhase("waiting");
      return;
    }
    setPhase("ready");
    setApproval(null);
    keys.current.resume = c.info.resume;
    void meetingId(c.info.resume.bytes).then((id) => (resumeMeeting.current = id));
    if (c.info.mode === "device") setRemembered(true);
    if (lastText.current) void c.session.send({ t: "text", ...lastText.current });
    // A connection that survived a server hiccup is left alone.
    if (c.initiator && !(peer.isOpen() && c.theirChannelOpen)) void peer.offer();
  };

  const approve = () => {
    const c = current.current;
    if (!c?.info || c.approved) return;
    c.approved = true;
    void c.session.send({ t: "approve", channelOpen: peer.isOpen() });
    maybeReady();
  };

  const onMessage = (message: AppMessage) => {
    const c = current.current;
    if (!c) return;
    if (message.t === "bye") return peerLeft();
    if (message.t === "approve") {
      c.theyApproved = true;
      c.theirChannelOpen = Boolean(message.channelOpen);
      return maybeReady();
    }
    // Nothing else is accepted from a device that hasn't been approved.
    if (!isReady()) return;
    if (message.t === "text") {
      if (typeof message.text !== "string" || message.id === lastReceived.current) return;
      lastReceived.current = message.id;
      const text = message.text.slice(0, 50_000);
      setReceived(text);
      history.add("received", text);
      notify("New text received");
    } else if (message.t === "offer" || message.t === "answer" || message.t === "ice") {
      peer.handle(message);
    } else if (message.t === "remember") {
      setRememberRequest({ name: String(message.name).slice(0, 60), secret: message.secret });
    } else if (message.t === "remembered" && offeredSecret.current) {
      const secret = offeredSecret.current;
      offeredSecret.current = "";
      void saveDevice(String(message.name), fromBase64(secret)).then(
        () => notify("Device remembered"),
        () => onError("Could not save the device in this browser."),
      );
    }
  };

  function startSession(initiator: boolean) {
    current.current?.session.close();
    const session: SecureSession = new SecureSession({
      role: initiator ? "initiator" : "responder",
      keys: [keys.current.resume, keys.current.device, keys.current.link].filter(
        (k): k is PairingKey => Boolean(k),
      ),
      send: (data) => socket.send({ type: "secure", data }),
      onEstablished: (info) => {
        const c = current.current;
        if (c?.session !== session) return;
        c.info = info;
        if (info.mode !== "resume") {
          // Not provably the same page as before, so drop the old connection and its queue.
          peer.close();
          engine.abandon();
          setRemembered(info.mode === "device");
        }
        const automatic =
          info.mode === "resume" ||
          info.mode === "device" ||
          (info.mode === "link" && !creator.current);
        if (automatic) approve();
        else {
          setApproval({ mode: info.mode, code: info.code, creator: creator.current });
          setPhase("approving");
          notify("A device wants to connect");
        }
      },
      onMessage: (m) => {
        if (current.current?.session === session) onMessage(m as AppMessage);
      },
      onError: (reason) => {
        if (current.current?.session !== session) return;
        endSession();
        onError(reason);
      },
    });
    current.current = {
      session,
      initiator,
      approved: false,
      theyApproved: false,
      theirChannelOpen: false,
    };
    setPhase("securing");
    setApproval(null);
    session.start();
  }

  function handleWire(wire: Wire) {
    if (wire?.step === "commit") startSession(false);
    current.current?.session.receive(wire);
  }

  const create = async () => {
    const secret = randomBytes(16);
    keys.current = { link: await pairingKey("link", secret) };
    creator.current = true;
    setLinkSecret(toBase64(secret));
    socket.connect({ type: "create" });
  };

  // `secret` comes from a QR code or join link; typed codes have none.
  const join = async (room: string, secret?: string) => {
    creator.current = false;
    keys.current = {};
    if (secret) {
      try {
        keys.current.link = await pairingKey("link", fromBase64(secret));
        setLinkSecret(secret);
      } catch {
        onError("That join link is damaged. Enter the 6-digit room code instead.");
        return;
      }
    }
    socket.connect({ type: "join", room });
  };

  const connectDevice = async (device: Device) => {
    creator.current = false;
    keys.current = { device: await deviceKey(device) };
    setRemembered(true);
    socket.connect({ type: "meet", id: device.id });
  };

  const leave = () => {
    void sendApp({ t: "bye" }).then(socket.leave);
  };

  // Turn away the device waiting for approval.
  const deny = () => {
    if (!creator.current) return leave();
    void sendApp({ t: "bye" }).then(() => {
      socket.send({ type: "kick" });
      endSession();
    });
  };

  const sendText = (text: string) => {
    if (socket.status !== "connected") return false;
    lastText.current = { id: toBase64(randomBytes(9)), text };
    history.add("sent", text);
    if (isReady()) {
      void sendApp({ t: "text", ...lastText.current });
      notify("Text sent");
    } else notify("Will send once connected");
    return true;
  };

  const remember = () => {
    offeredSecret.current = newDeviceSecret();
    setRemembered(true);
    void sendApp({ t: "remember", secret: offeredSecret.current, name: thisDeviceName() });
    notify("Asked the other device to remember this one");
  };

  const answerRemember = (accept: boolean) => {
    const request = rememberRequest;
    setRememberRequest(null);
    if (!accept || !request) return;
    void saveDevice(request.name, fromBase64(request.secret)).then(
      () => {
        setRemembered(true);
        void sendApp({ t: "remembered", name: thisDeviceName() });
        notify("Device remembered");
      },
      () => onError("Could not save the device in this browser."),
    );
  };

  return {
    status: socket.status,
    room: socket.room,
    // Meeting IDs aren't codes anyone should see or type.
    code: /^\d{6}$/.test(socket.room) ? socket.room : "",
    peerConnected: socket.peerPresent || peer.ready,
    phase,
    approval,
    approve,
    deny,
    linkSecret,
    rtcReady: peer.ready,
    rtcFailed: peer.failed,
    route: peer.route,
    transfers,
    sendFiles: (files: Iterable<File>) => engine.add(files),
    cancelTransfer: (id: string) => engine.cancel(id),
    clearTransfers: () => engine.clear(),
    received,
    history: history.entries,
    sendText,
    canRemember: phase === "ready" && !remembered,
    remember,
    rememberRequest,
    answerRemember,
    create,
    join,
    connectDevice,
    leave,
  };
}
