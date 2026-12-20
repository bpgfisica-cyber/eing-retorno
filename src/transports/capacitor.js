// Transporte nativo Android/iOS: plugin local "WingUdp" (plugins/wing-udp).
// Os bytes atravessam a ponte JS↔nativo em base64.
import { nativeUdp } from './index.js';

const b64enc = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const b64dec = (b) => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };

export function capacitorTransport() {
  const Udp = nativeUdp();
  let handler = null;
  let listener = null;
  let tcpListener = null;
  let onTcpClosed = null;
  let opened = false;
  let bcast = [];
  return {
    kind: 'native',
    broadcastAddresses: () => bcast,
    /** Abre o socket UDP (idempotente). opts.port: porta local desejada (0 = qualquer). */
    async open(h, opts = {}) {
      handler = h;
      if (opened) return;
      listener = await Udp.addListener('packet', (e) => handler?.(b64dec(e.data), e.address, e.port));
      await Udp.bind({ port: opts.port || 0 });
      try { bcast = (await Udp.getBroadcastAddresses()).addresses || []; } catch { bcast = []; }
      opened = true;
    },
    send(bytes, address, port) {
      Udp.send({ address, port, data: b64enc(bytes) }).catch(() => {});
    },
    async setBroadcast(enabled) { await Udp.setBroadcast({ enabled }); },
    async close() {
      if (!opened) return;
      opened = false;
      await listener?.remove();
      await Udp.close();
    },
    // ---- TCP (protocolo nativo da WING, usado para os medidores)
    async tcpConnect(host, port, onClosed) {
      onTcpClosed = onClosed;
      if (!tcpListener) tcpListener = await Udp.addListener('tcpClosed', () => onTcpClosed?.());
      await Udp.tcpConnect({ host, port });
    },
    tcpSend(bytes) { Udp.tcpSend({ data: b64enc(bytes) }).catch(() => onTcpClosed?.()); },
    async netInfo() { try { return await Udp.netInfo(); } catch { return null; } },
    async tcpClose() { try { await Udp.tcpClose(); } catch { /* ignore */ } },
  };
}
