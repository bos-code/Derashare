import type { Device } from "@/lib/devices";

type Props = {
  devices: Device[];
  online: Record<string, boolean>;
  onConnect: (device: Device) => void;
  onRename: (id: string, name: string) => void;
  onForget: (id: string) => void;
};

export function DeviceList({ devices, online, onConnect, onRename, onForget }: Props) {
  if (!devices.length) return null;

  return (
    <div className="devices">
      <div className="tabsTitle">YOUR DEVICES</div>
      {devices.map((device) => (
        <div key={device.id} className="device">
          <button className="deviceMain" onClick={() => onConnect(device)}>
            <span className={`dot ${online[device.id] ? "connected" : ""}`} />
            <strong>{device.name}</strong>
            <span>{online[device.id] ? "Online" : "Offline"}</span>
          </button>
          <button
            aria-label={`Rename ${device.name}`}
            onClick={() => {
              const name = window.prompt("Name this device", device.name)?.trim();
              if (name) onRename(device.id, name);
            }}
          >
            Rename
          </button>
          <button
            aria-label={`Forget ${device.name}`}
            onClick={() =>
              window.confirm(`Forget ${device.name}? You will need to pair it again.`) &&
              onForget(device.id)
            }
          >
            Forget
          </button>
        </div>
      ))}
    </div>
  );
}
