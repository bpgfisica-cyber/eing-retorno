// Transporte desktop (Windows/macOS/Linux): sockets do Node no processo principal do Electron,
// expostos com segurança pelo preload (window.wingUdp).
export function electronTransport() {
  const api = window.wingUdp;
  let handler = null;
  let opened = false;
  let off = null;
  let offTcp = null;
  let bcast = [];
  return {
    kind: 'electron',
    broadcastAddresses: () => bcast,
    async open(h, opts = {}) {
      handler = h;
      if (opened) return;
      off = api.onPacket((data, address, port) => handler?.(new Uint8Array(data), address, port));
      await api.bind(opts.port || 0);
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
    async tcpConnect(host, port, onClosed) {
      offTcp?.();
      offTcp = api.onTcpClosed(() => onClosed?.());
      await api.tcpConnect(host, port);
    },
    tcpSend(bytes) { api.tcpSend(bytes); },
    async tcpClose() { offTcp?.(); offTcp = null; await api.tcpClose(); },
  };
}
