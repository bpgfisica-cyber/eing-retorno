// Transporte desktop (Windows/macOS/Linux): socket UDP do Node no processo principal do Electron,
// exposto com segurança pelo preload (window.wingUdp).
export function electronTransport() {
  const api = window.wingUdp;
  let handler = null;
  let opened = false;
  let off = null;
  let bcast = [];
  return {
    kind: 'electron',
    broadcastAddresses: () => bcast,
    async open(h) {
      handler = h;
      if (opened) return;
      off = api.onPacket((data, address, port) => handler?.(new Uint8Array(data), address, port));
      await api.bind();
      bcast = await api.broadcastAddresses();
      opened = true;
    },
    send(bytes, address, port) { api.send(bytes, address, port); },
    async setBroadcast(enabled) { await api.setBroadcast(enabled); },
    async close() {
      if (!opened) return;
      opened = false;
      off?.();
      await api.close();
    },
  };
}
