import { useCallback, useEffect, useRef, useState } from "react";
import { deviceId } from "@/hooks/useRoomSocket";
import { forgetDevice, listDevices, renameDevice, type Device } from "@/lib/devices";
import { WS_URL, type ServerMessage } from "@/lib/protocol";

// Remembered devices, and while on the home screen, which of them are around. A device that opens
// a connection to this one is accepted automatically: remembering it was the consent.
export function useDevices(idle: boolean, onInvite: (device: Device) => void) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [online, setOnline] = useState<Record<string, boolean>>({});
  const inviteRef = useRef(onInvite);
  inviteRef.current = onInvite;

  const refresh = useCallback(() => {
    listDevices().then(setDevices, () => {});
  }, []);
  useEffect(() => {
    if (idle) refresh();
  }, [idle, refresh]);

  useEffect(() => {
    if (!idle || !devices.length) return;
    let socket: WebSocket;
    let timer: number;
    let attempts = 0;
    let stopped = false;
    const open = () => {
      socket = new WebSocket(WS_URL);
      socket.onopen = () => {
        attempts = 0;
        socket.send(
          JSON.stringify({ type: "watch", ids: devices.map((d) => d.id), device: deviceId() }),
        );
      };
      socket.onmessage = (event) => {
        const data: ServerMessage = JSON.parse(event.data);
        if (data.type === "presence") setOnline((o) => ({ ...o, [data.id]: data.online }));
        if (data.type === "invite") {
          const device = devices.find((d) => d.id === data.id);
          if (device) inviteRef.current(device);
        }
      };
      socket.onclose = () => {
        setOnline({});
        if (!stopped) timer = window.setTimeout(open, Math.min(30_000, 1000 * 2 ** attempts++));
      };
    };
    open();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      socket.close();
      setOnline({});
    };
  }, [idle, devices]);

  const rename = (id: string, name: string) => renameDevice(id, name).then(refresh);
  const forget = (id: string) => forgetDevice(id).then(refresh);

  return { devices, online, rename, forget };
}
