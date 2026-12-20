// Testes do motor do app: em memória (modo simulador) e sobre UDP real (como na mesa).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { Engine, parseDiscovery } from '../src/core/engine.js';
import { WingSim } from '../src/core/sim.js';
import { memoryTransport } from '../src/transports/memory.js';
import { nodeTransport } from '../src/transports/node.js';
import { encodeMessage, decodePacket, argNumber } from '../src/core/osc.js';
import { P, assertWritable, UnsafeWriteError } from '../src/core/paths.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memStorage = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v) }; };

function harness(transport, storage = memStorage()) {
  const e = new Engine({ transport, simTransport: () => memoryTransport(), storage });
  const msgs = [];
  const waiters = [];
  e.onMessage = (m) => {
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].pred(m)) { waiters[i].res(m); waiters.splice(i, 1); }
  };
  const wait = (pred, ms = 4000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), ms); waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } }); });
  };
  return { e, msgs, wait, storage };
}

// --------- simulador acessível por UDP real (portas de teste no lugar de 2222/2223)
const PORTS = { 2222: 34222, 2223: 34223 };
let sim, discSock, oscSock;
before(async () => {
  discSock = dgram.createSocket('udp4');
  oscSock = dgram.createSocket('udp4');
  sim = new WingSim({
    emit: (bytes, client, fromPort) => {
      const [addr, port] = client.split(':');
      (fromPort === 2222 ? discSock : oscSock).send(bytes, Number(port), addr);
    },
  });
  discSock.on('message', (m, r) => sim.handle(new Uint8Array(m), 2222, `${r.address}:${r.port}`));
  oscSock.on('message', (m, r) => sim.handle(new Uint8Array(m), 2223, `${r.address}:${r.port}`));
  await new Promise((r) => discSock.bind(PORTS[2222], '127.0.0.1', r));
  await new Promise((r) => oscSock.bind(PORTS[2223], '127.0.0.1', r));
  sim.start();
});
after(() => { sim.stop(); discSock.close(); oscSock.close(); });

test('OSC ida e volta + leitura do formato ",sff" da WING', () => {
  const [m] = decodePacket(encodeMessage('/ch/1/send/2/lvl', [{ type: 's', value: '-6.0' }, { type: 'f', value: 0.5 }, { type: 'f', value: -6 }]));
  assert.equal(m.address, '/ch/1/send/2/lvl');
  assert.equal(argNumber(m.args), -6);
  assert.equal(argNumber([{ type: 's', value: '-oo' }]), -144);
});

test('isolamento do PA', () => {
  assert.doesNotThrow(() => assertWritable(P.sendLvl('ch', 1, 1)));
  assert.doesNotThrow(() => assertWritable(P.busMute(16)));
  for (const bad of ['/main/1/fdr', '/mtx/1/fdr', '/ch/1/in/set/g', '/ch/1/fdr', P.busTrim(1), '/io/in/A/1/g', '/ch/1/send/1/pon', '/main/1/mode']) {
    assert.throws(() => assertWritable(bad), UnsafeWriteError, bad);
  }
});

test('descoberta: formato da resposta', () => {
  assert.deepEqual(parseDiscovery('WING,192.168.1.102,PALCO,wing-rack,S1,3.0.5', 'x'),
    { ip: '192.168.1.102', name: 'PALCO', model: 'wing-rack', serial: 'S1', firmware: '3.0.5' });
});

test('modo simulador (em memória): conecta, sincroniza e mixa', async () => {
  const { e, wait, msgs } = harness(null);
  e.post({ t: 'hello' });
  e.post({ t: 'connect', sim: true });
  await wait((m) => m.t === 'status' && m.link === 'online');
  await wait((m) => m.t === 'summary' && m.buses[6].name === 'P10 4');
  e.post({ t: 'select', bus: 7 });
  const st = await wait((m) => m.t === 'busState' && m.master.name === 'P10 4');
  assert.equal(st.master.lvl, -3);
  e.post({ t: 'send', bus: 7, src: 'ch.21', field: 'lvl', v: 4 });
  await sleep(60);
  assert.equal(e.t.sim.values.get(P.sendLvl('ch', 21, 7)), 4);
  await wait((m) => m.t === 'm');
  e.post({ t: 'send', bus: 7, src: 'ch.1', field: 'gain', v: 1 });
  await wait((m) => m.t === 'err');
  assert.ok(msgs.some((m) => m.t === 'status' && m.console?.name === 'WING-RACK-SIM'));
  await e.disconnect();
});

test('rede real (UDP): descoberta, conexão, ida e volta com a mesa', async () => {
  const { e, wait } = harness(nodeTransport({ portMap: PORTS }));
  // descoberta por unicast no loopback (broadcast não chega ao 127.0.0.1)
  e.real.broadcastAddresses = () => ['127.0.0.1'];
  e.post({ t: 'discover' });
  const found = await wait((m) => m.t === 'consoles');
  assert.equal(found.list[0]?.name, 'WING-RACK-SIM');

  e.post({ t: 'hello' });
  e.post({ t: 'connect', ip: '127.0.0.1' });
  await wait((m) => m.t === 'status' && m.link === 'online');
  await wait((m) => m.t === 'summary' && m.buses[0].name === 'BATERA');
  e.post({ t: 'select', bus: 2 });
  await wait((m) => m.t === 'busState' && m.master.name === 'BAIXISTA');

  // celular → mesa
  e.post({ t: 'send', bus: 2, src: 'ch.9', field: 'lvl', v: -4.5 });
  e.post({ t: 'master', bus: 2, field: 'mute', v: true });
  await sleep(80);
  assert.equal(sim.values.get(P.sendLvl('ch', 9, 2)), -4.5);
  assert.equal(sim.values.get(P.busMute(2)), 1);

  // mesa → celular (técnico mexe na console)
  const tech = dgram.createSocket('udp4');
  tech.send(encodeMessage(P.sendLvl('ch', 21, 2), [{ type: 'f', value: 2 }]), PORTS[2223], '127.0.0.1');
  await wait((m) => m.t === 'p' && m.ops.some((o) => o[2] === 'ch.21' && o[4] === 2));
  tech.close();

  // throttling: 200 movimentos → poucos pacotes, último valor vence
  const before = sim.rxSets;
  for (let i = 0; i < 200; i++) e.post({ t: 'send', bus: 2, src: 'ch.1', field: 'lvl', v: -40 + i * 0.2 });
  await sleep(200);
  assert.ok(sim.rxSets - before < 40, `pacotes: ${sim.rxSets - before}`);
  assert.ok(Math.abs(sim.values.get(P.sendLvl('ch', 1, 2)) - (-40 + 199 * 0.2)) < 0.01);
  await e.disconnect();
});

test('trava por PIN: prende no bus, bloqueia troca de console e persiste', async () => {
  const storage = memStorage();
  const { e, wait } = harness(null, storage);
  e.post({ t: 'hello' });
  e.post({ t: 'connect', sim: true });
  await wait((m) => m.t === 'status' && m.link === 'online');
  e.post({ t: 'select', bus: 4 });
  e.post({ t: 'lock', pin: '1234' });
  const lk = await wait((m) => m.t === 'lock' && m.bus === 4);
  e.post({ t: 'select', bus: 5 });
  await wait((m) => m.t === 'err' && /travado/.test(m.msg));
  e.post({ t: 'connect', ip: '10.0.0.1' });
  await wait((m) => m.t === 'err' && /Destrave/.test(m.msg));
  await e.disconnect();

  // app reaberto: mesma trava (o UI guarda bus+hash), entra direto no bus 4
  const h2 = harness(null, storage);
  h2.e.post({ t: 'hello', lockBus: 4, lockHash: lk.hash });
  const st = await h2.wait((m) => m.t === 'busState');
  assert.equal(st.bus, 4);
  h2.e.post({ t: 'unlock', pin: '9999' });
  await h2.wait((m) => m.t === 'err' && /PIN/.test(m.msg));
  h2.e.post({ t: 'unlock', pin: '1234' });
  await h2.wait((m) => m.t === 'lock' && m.bus === null);
  await h2.e.disconnect();
});

test('reconexão automática quando a mesa some e volta', async () => {
  const { e, wait, msgs } = harness(nodeTransport({ portMap: PORTS }));
  e.post({ t: 'hello' });
  e.post({ t: 'connect', ip: '127.0.0.1' });
  await wait((m) => m.t === 'status' && m.link === 'online');
  e.lastRx = Date.now() - 10000; // simula 10 s de silêncio
  e.keepAlive();
  await wait((m) => m.t === 'status' && m.link === 'reconnecting');
  const n = msgs.length;
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(msgs.slice(n).some((m) => m.t === 'status' && m.link === 'online'));
  await e.disconnect();
});

test('diagnóstico de rede: mostra resposta da descoberta e do OSC', async () => {
  const { e, wait } = harness(nodeTransport({ portMap: PORTS }));
  e.real.broadcastAddresses = () => [];
  e.post({ t: 'diag', ip: '127.0.0.1' });
  const r = await wait((m) => m.t === 'diag', 5000);
  assert.ok(r.discovery.some((x) => x.includes('WING-RACK-SIM')), JSON.stringify(r.discovery));
  assert.ok(r.osc.some((x) => x.includes('/bus/1/name') && x.includes('BATERA')), JSON.stringify(r.osc));
  await e.real.close();
});

test('medidores reais: pede pelo TCP 2222 (canal 3) e lê o pacote UDP', async () => {
  const net = await import('node:net');
  const { meterRequest, parseMeterPacket, pickUdpPort } = await import('../src/core/engine.js');
  // pedido: canal nativo 3, porta, ID, coleção ch 1–40 / aux 1–8 / bus, volta ao canal 1
  const req = meterRequest(0x9c40, 3);
  assert.deepEqual([...req.slice(0, 5)], [0xdf, 0xd3, 0xd3, 0x9c, 0x40]);
  assert.deepEqual([...req.slice(-4)], [0x02, 0xde, 0xdf, 0xd1]); // bus 3 → índice 2, fim da coleção, volta ao canal 1
  for (let i = 0; i < 500; i++) { const p = pickUdpPort(); assert.ok((p >> 8) !== 0xdf && (p & 0xff) !== 0xdf); }

  // "WING" falsa no TCP (mesmo número da porta de descoberta de teste)
  const got = [];
  const server = net.createServer((c) => c.on('data', (d) => got.push(...d)));
  await new Promise((r) => server.listen(PORTS[2222], '127.0.0.1', r));

  const st = memStorage(); st.set('realMeters', true);
  const { e, wait } = harness(nodeTransport({ portMap: PORTS }), st);
  e.post({ t: 'hello' });
  e.post({ t: 'connect', ip: '127.0.0.1' });
  await wait((m) => m.t === 'status' && m.link === 'online');
  e.post({ t: 'select', bus: 2 });
  for (let i = 0; i < 40 && got.length < 10; i++) await sleep(50);
  assert.deepEqual(got.slice(0, 3), [0xdf, 0xd3, 0xd3]);
  assert.equal((got[3] << 8) | got[4], e.udpPort);

  // pacote de medidores: ch1 entrada -12 dB, bus saída L -6 / R -7
  const words = new Int16Array((40 + 8 + 1) * 8).fill(-120 * 256);
  words[0] = -12 * 256; words[1] = -20 * 256;
  const b = (40 + 8) * 8; words[b + 2] = -6 * 256; words[b + 3] = -7 * 256;
  const pkt = new Uint8Array(4 + words.length * 2);
  pkt.set([0x00, 0x00, 0x52, 0x54]);
  const dv = new DataView(pkt.buffer);
  words.forEach((w, i) => dv.setInt16(4 + i * 2, w));
  assert.equal(parseMeterPacket(pkt).ch['ch.1'], -12);
  const u = dgram.createSocket('udp4');
  u.send(pkt, e.udpPort, '127.0.0.1');
  const m = await wait((x) => x.t === 'm' && x.ch && x.ch['ch.1'] === -12);
  assert.equal(m.l, -6); assert.equal(m.r, -7);
  u.close();
  await e.disconnect();
  server.close();
});

test('padrão (medidores reais desligados): porta UDP livre e nenhuma conexão TCP', async () => {
  const net = await import('node:net');
  let tcpHits = 0;
  const server = net.createServer((c) => { tcpHits++; c.destroy(); });
  await new Promise((r) => server.listen(PORTS[2222], '127.0.0.1', r));
  const { e, wait } = harness(nodeTransport({ portMap: PORTS }));
  e.post({ t: 'hello' });
  e.post({ t: 'connect', ip: '127.0.0.1' });
  await wait((m) => m.t === 'status' && m.link === 'online');
  await sleep(300);
  assert.equal(e.udpPort, 0);
  assert.equal(tcpHits, 0);
  await e.disconnect();
  server.close();
});

test('PRE/POST do envio pode ser trocado (só PRE ou POST, só no bus selecionado)', async () => {
  const { e, wait } = harness(null);
  e.post({ t: 'hello' });
  e.post({ t: 'connect', sim: true });
  await wait((m) => m.t === 'status' && m.link === 'online');
  e.post({ t: 'select', bus: 1 });
  await wait((m) => m.t === 'busState');
  e.post({ t: 'send', bus: 1, src: 'ch.23', field: 'mode', v: 'POST' });
  await sleep(60);
  assert.equal(e.t.sim.values.get(P.sendMode('ch', 23, 1)), 'POST');
  e.post({ t: 'send', bus: 1, src: 'ch.23', field: 'mode', v: 'PRE' });
  await sleep(60);
  assert.equal(e.t.sim.values.get(P.sendMode('ch', 23, 1)), 'PRE');
  e.post({ t: 'send', bus: 1, src: 'ch.23', field: 'mode', v: 'GRP' });
  await wait((m) => m.t === 'err' && /Modo/.test(m.msg));
  assert.throws(() => assertWritable('/main/1/mode'));
  await e.disconnect();
});
