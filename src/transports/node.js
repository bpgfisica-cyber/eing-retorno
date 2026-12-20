// Transporte Node (testes e ferramentas de linha de comando).
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';

export function nodeTransport({ portMap = {} } = {}) {
  let sock = null;
  let handler = null;
  let tcp = null;
  return {
    kind: 'node',
    broadcastAddresses() {
      try {
        return Object.values(os.networkInterfaces()).flat()
          .filter((i) => i && i.family === 'IPv4' && !i.internal)
          .map((i) => i.address.split('.').map((o, k) => o | (~Number(i.netmask.split('.')[k]) & 255)).join('.'));
      } catch { return []; }
    },
    open(h, opts = {}) {
      handler = h;
      if (sock) return Promise.resolve();
      return new Promise((res, rej) => {
        const s = dgram.createSocket('udp4');
        s.on('message', (m, r) => handler?.(new Uint8Array(m), r.address, r.port));
        s.once('error', (e) => { sock = null; rej(e); });
        s.bind(opts.port || 0, () => { sock = s; res(); });
      });
    },
    send(bytes, address, port) { sock?.send(bytes, portMap[port] ?? port, address); },
    async setBroadcast(on) { sock?.setBroadcast(on); },
    async close() { sock?.close(); sock = null; tcp?.destroy(); tcp = null; },
    tcpConnect(host, port, onClosed) {
      return new Promise((res, rej) => {
        tcp?.destroy();
        const c = net.connect({ host, port: portMap[port] ?? port });
        c.setNoDelay(true);
        c.once('connect', () => { tcp = c; res(); });
        c.once('error', (e) => { if (tcp !== c) rej(e); });
        c.on('data', () => {});
        c.on('close', () => { if (tcp === c) { tcp = null; onClosed?.(); } });
      });
    },
    tcpSend(bytes) { tcp?.write(bytes); },
    async tcpClose() { const c = tcp; tcp = null; c?.destroy(); },
  };
}
