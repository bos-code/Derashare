import { useCallback, useEffect, useRef, useState } from "react";

// Used until the server sends its own list (which may include TURN relays).
const FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];
// How long to wait for the data channel to open before telling the user it isn't going to.
const CONNECT_TIMEOUT_MS = 20_000;
// Automatic attempts to rebuild a dropped connection before giving up.
const MAX_RETRIES = 3;

export type Route = "direct" | "relayed" | null;
type Signal =
  | { t: "offer" | "answer"; sdp: RTCSessionDescriptionInit }
  | { t: "ice"; candidate: RTCIceCandidateInit };

type Options = {
  iceServers: RTCIceServer[] | null;
  // Sends through the encrypted session, so the server can't swap connection fingerprints.
  sendSignal: (signal: Signal) => void;
  onOpen: (channel: RTCDataChannel) => void;
  onClosed: () => void;
  // Whether there is a verified session to rebuild the connection over.
  canRetry: () => boolean;
  onError: (message: string) => void;
};

async function routeOf(pc: RTCPeerConnection): Promise<Route> {
  const stats = await pc.getStats();
  let pairId = "";
  stats.forEach((s) => {
    if (s.type === "transport" && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
  });
  if (!pairId)
    stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pairId = s.id;
    });
  const pair = stats.get(pairId);
  if (!pair) return null;
  const types = [pair.localCandidateId, pair.remoteCandidateId].map(
    (id) => stats.get(id)?.candidateType,
  );
  return types.includes("relay") ? "relayed" : "direct";
}

// The WebRTC data channel that carries files directly between the two devices.
export function usePeerConnection(options: Options) {
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [route, setRoute] = useState<Route>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const channelRef = useRef<RTCDataChannel | null>(null);
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const retries = useRef(0);
  const offering = useRef(false);
  const timers = useRef<{ connect?: number; retry?: number }>({});
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const clearTimers = useCallback(() => {
    window.clearTimeout(timers.current.connect);
    window.clearTimeout(timers.current.retry);
  }, []);

  const drop = useCallback(() => {
    const had = channelRef.current;
    channelRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    pendingIce.current = [];
    setReady(false);
    setRoute(null);
    if (had) optionsRef.current.onClosed();
  }, []);

  const close = useCallback(() => {
    clearTimers();
    offering.current = false;
    retries.current = 0;
    setFailed(false);
    drop();
  }, [clearTimers, drop]);

  const isOpen = useCallback(() => channelRef.current?.readyState === "open", []);

  const makePeer = useCallback(() => {
    drop();
    clearTimers();
    setFailed(false);
    const pc = new RTCPeerConnection({
      iceServers: optionsRef.current.iceServers ?? FALLBACK_ICE_SERVERS,
    });
    pcRef.current = pc;

    // Rebuild after a failure. Only the side that made the offer does, so they don't collide.
    const lost = () => {
      if (pcRef.current !== pc) return;
      const offered = offering.current;
      drop();
      if (!optionsRef.current.canRetry()) return;
      if (retries.current >= MAX_RETRIES) setFailed(true);
      else if (offered)
        timers.current.retry = window.setTimeout(
          () => optionsRef.current.canRetry() && void offerRef.current(),
          1000 * 2 ** retries.current++,
        );
    };

    const bind = (channel: RTCDataChannel) => {
      channelRef.current = channel;
      channel.binaryType = "arraybuffer";
      channel.onopen = () => {
        if (channelRef.current !== channel) return;
        window.clearTimeout(timers.current.connect);
        retries.current = 0;
        setFailed(false);
        setReady(true);
        optionsRef.current.onError("");
        optionsRef.current.onOpen(channel);
        void routeOf(pc).then(setRoute, () => {});
      };
      channel.onclose = () => {
        if (channelRef.current === channel) lost();
      };
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) optionsRef.current.sendSignal({ t: "ice", candidate: e.candidate.toJSON() });
    };
    pc.ondatachannel = (e) => bind(e.channel);
    pc.onconnectionstatechange = () => {
      if (pcRef.current !== pc) return;
      // "disconnected" often recovers by itself; show it, and restore readiness if it does.
      if (pc.connectionState === "disconnected") setReady(false);
      if (pc.connectionState === "connected" && isOpen()) setReady(true);
      if (pc.connectionState === "failed") lost();
    };

    timers.current.connect = window.setTimeout(() => {
      if (pcRef.current !== pc || isOpen()) return;
      setFailed(true);
      optionsRef.current.onError(
        "Couldn't open a direct connection to the other device, so file sharing is unavailable. Text still works. Try both devices on the same Wi-Fi, or leave and rejoin.",
      );
    }, CONNECT_TIMEOUT_MS);
    return { pc, bind };
  }, [clearTimers, drop, isOpen]);

  const offer = useCallback(async () => {
    try {
      offering.current = true;
      const { pc, bind } = makePeer();
      bind(pc.createDataChannel("files", { ordered: true }));
      const sdp = await pc.createOffer();
      await pc.setLocalDescription(sdp);
      optionsRef.current.sendSignal({ t: "offer", sdp });
    } catch {
      optionsRef.current.onError("Could not prepare peer-to-peer file sharing.");
    }
  }, [makePeer]);
  const offerRef = useRef(offer);
  offerRef.current = offer;

  const apply = useCallback(
    async (signal: Signal) => {
      const flush = async (pc: RTCPeerConnection) => {
        for (const candidate of pendingIce.current.splice(0))
          await pc.addIceCandidate(candidate).catch(() => {});
      };
      if (signal.t === "offer") {
        offering.current = false;
        const { pc } = makePeer();
        await pc.setRemoteDescription(signal.sdp);
        await flush(pc);
        const sdp = await pc.createAnswer();
        await pc.setLocalDescription(sdp);
        optionsRef.current.sendSignal({ t: "answer", sdp });
      } else if (signal.t === "answer") {
        const pc = pcRef.current;
        if (!pc) return;
        await pc.setRemoteDescription(signal.sdp);
        await flush(pc);
      } else if ("candidate" in signal) {
        const pc = pcRef.current;
        if (!pc?.remoteDescription) pendingIce.current.push(signal.candidate);
        else await pc.addIceCandidate(signal.candidate).catch(() => {});
      }
    },
    [makePeer],
  );

  // Signals are applied one at a time, in the order they arrive.
  const handle = useCallback(
    (signal: Signal) => {
      chain.current = chain.current
        .then(() => apply(signal))
        .catch(() => optionsRef.current.onError("File connection negotiation failed."));
    },
    [apply],
  );

  useEffect(
    () => () => {
      clearTimers();
      pcRef.current?.close();
    },
    [clearTimers],
  );

  return { ready, failed, route, offer, handle, close, isOpen };
}
