// Transporte em memória: o app conversa com o simulador embutido (sem rede).
import { WingSim } from '../core/sim.js';

export function memoryTransport({ chaos = false } = {}) {
  let sim = null;
  let handler = null;
  return {
    kind: 'memory',
    get sim() { return sim; },
    async open(h) {
      handler = h;
      if (!sim) {
        sim = new WingSim({ chaos, emit: (bytes) => queueMicrotask(() => handler?.(bytes, '127.0.0.1')) });
        sim.start();
      }
    },
    send(bytes, _host, port) {
      const copy = bytes.slice();
      queueMicrotask(() => sim?.handle(copy, port, 'app'));
    },
    async setBroadcast() {},
    async close() { sim?.stop(); sim = null; handler = null; },
  };
}
