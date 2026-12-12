// Transporte Node (testes e ferramentas de linha de comando).
import dgram from 'node:dgram';
import os from 'node:os';

export function nodeTransport({ portMap = {} } = {}) {
  let sock = null;
  let handler = null;
  return {
    kind: 'node',
    broadcastAddresses() {
      try {
        return Object.values(os.networkInterfaces()).flat()
          .filter((i) => i && i.family === 'IPv4' && !i.internal)
          .map((i) => i.address.split('.').map((o, k) => o | (~Number(i.netmask.split('.')[k]) & 255)).join('.'));
      } catch { return []; }
    },
    open(h) {
      handler = h;
      if (sock) return Promise.resolve();
      return new Promise((res, rej) => {
        sock = dgram.createSocket('udp4');
        sock.on('message', (m, r) => handler?.(new Uint8Array(m), r.address, r.port));
        sock.once('error', rej);
        sock.bind(0, () => res());
      });
    },
    send(bytes, address, port) { sock?.send(bytes, portMap[port] ?? port, address); },
    async setBroadcast(on) { sock?.setBroadcast(on); },
    async close() { sock?.close(); sock = null; },
  };
}
