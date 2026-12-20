// Motor do app: fala DIRETO com a WING pelo Wi-Fi (sem servidor).
// - Descoberta (UDP 2222: "WING?" → "WING,ip,nome,modelo,serial,firmware")
// - Controle OSC (UDP 2223): assinatura, keep-alive, reconexão, ressincronização
// - Espelho de estado + patches para a interface
// - Isolamento do PA (guarda de escrita) + throttling por endereço
// - Trava por PIN do aparelho
// A interface conversa com o motor pelas mesmas mensagens {t:...} de sempre.
import { decodePacket, encodeMessage, argNumber, argString, textBytes, bytesText } from './osc.js';
import { NODES, NUM_BUS, P, DB_MIN, allSources, parseSrcId, assertWritable, clampDb, UnsafeWriteError } from './paths.js';

const OSC_PORT = 2223;
const DISC_PORT = 2222;
const SUBSCRIBE = '/*S'; // VERIFICAR no seu firmware
const SUBSCRIBE_EVERY = 8000;
const KEEPALIVE_EVERY = 2000;
const OFFLINE_AFTER = 6000;
const THROTTLE_MS = 16;
const FLUSH_MS = 20;
const NATIVE_PORT = 2222; // TCP: protocolo nativo (usado só para pedir medidores)
const METER_RENEW_MS = 3000; // a WING para de mandar medidores após 5 s sem renovação
const METER_RETRY_MS = 10000;
// ID do pedido de medidores (4 bytes). Começa com 0x00 para nunca ser confundido com OSC ('/') ou descoberta ('W').
const METER_ID = [0x00, 0x00, 0x52, 0x54];
const N_CH = 40;
const N_AUX = 8;

/** Porta UDP local fixa por sessão (precisa ser conhecida para a WING mandar os medidores). Evita 0xDF (byte de escape do protocolo nativo). */
export function pickUdpPort(rnd = Math.random) {
  for (;;) {
    const p = 40000 + Math.floor(rnd() * 20000);
    if ((p >> 8) !== 0xdf && (p & 0xff) !== 0xdf) return p;
  }
}

/** Pedido de medidores: canais 1–40, aux 1–8 e o bus selecionado. */
export function meterRequest(udpPort, bus) {
  const idx = (n) => Array.from({ length: n }, (_, i) => i);
  return new Uint8Array([
    0xdf, 0xd3, // seleciona o canal nativo 3 (medidores)
    0xd3, udpPort >> 8, udpPort & 0xff, // porta UDP que recebe os dados
    0xd4, ...METER_ID, // ID do relatório
    0xdc, 0xa0, ...idx(N_CH), 0xa1, ...idx(N_AUX), 0xa2, Math.max(0, (bus || 1) - 1), 0xde,
    0xdf, 0xd1, // volta ao canal nativo 1
  ]);
}
export const meterRenew = () => new Uint8Array([0xdf, 0xd3, 0xd4, ...METER_ID, 0xdf, 0xd1]);

/** Converte um pacote de medidores (ID + palavras int16 em 1/256 dB) em níveis. */
export function parseMeterPacket(bytes) {
  if (bytes.length < 4 + (N_CH + N_AUX + 1) * 16) return null;
  for (let i = 0; i < 4; i++) if (bytes[i] !== METER_ID[i]) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const w = (k) => dv.getInt16(4 + k * 2) / 256;
  const ch = {};
  for (let i = 0; i < N_CH; i++) ch[`ch.${i + 1}`] = Math.max(w(i * 8), w(i * 8 + 1));
  for (let j = 0; j < N_AUX; j++) ch[`aux.${j + 1}`] = Math.max(w((N_CH + j) * 8), w((N_CH + j) * 8 + 1));
  const b = (N_CH + N_AUX) * 8;
  return { ch, l: w(b + 2), r: w(b + 3) }; // bus: saída L/R
}

export function parseDiscovery(text, fallbackIp) {
  const p = text.trim().split(',');
  if (p[0] !== 'WING') return null;
  return { ip: p[1] || fallbackIp, name: p[2] || 'WING', model: p[3] || '?', serial: p[4] || '', firmware: p[5] || '?' };
}

function hashPin(pin, salt) {
  let h = 0x811c9dc5;
  for (const ch of `${salt}:${pin}:wing-retorno`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16);
}

class Store {
  constructor() {
    this.sources = new Map();
    this.sends = [];
    this.buses = [];
    for (const s of allSources()) this.sources.set(s.id, { id: s.id, kind: s.kind, idx: s.idx, name: s.kind === 'ch' ? `CH ${s.idx}` : `AUX ${s.idx}`, color: 0 });
    for (let b = 1; b <= NUM_BUS; b++) {
      this.sends[b] = new Map(allSources().map((s) => [s.id, { lvl: DB_MIN, on: true, pan: 0, mode: 'POST' }]));
      this.buses[b] = { idx: b, name: `BUS ${b}`, color: 0, lvl: 0, mute: false, width: 100, mono: false, trim: 0, comp: false };
    }
  }
  apply(d, v) {
    if (d.kind === 'srcName' || d.kind === 'srcCol') {
      const s = this.sources.get(d.src);
      const f = d.kind === 'srcName' ? 'name' : 'color';
      const nv = f === 'name' ? String(v) : Number(v);
      // Nome vazio no próprio canal = herda da fonte: mantém o nome que veio de /$name.
      if (f === 'name' && !nv.trim()) return null;
      if (f === 'color' && !nv) return null;
      if (s[f] === nv) return null;
      s[f] = nv;
      return ['src', s.id, f, nv];
    }
    if (d.kind === 'send') {
      const st = this.sends[d.bus].get(d.src);
      const nv = d.field === 'on' ? Number(v) !== 0 : d.field === 'mode' ? String(v).toUpperCase() : Number(v);
      if (st[d.field] === nv) return null;
      st[d.field] = nv;
      return ['send', d.bus, d.src, d.field, nv];
    }
    const b = this.buses[d.bus];
    const nv = d.field === 'mute' || d.field === 'comp' || d.field === 'mono' ? Number(v) !== 0 : d.field === 'name' ? String(v) : Number(v);
    if (b[d.field] === nv) return null;
    b[d.field] = nv;
    return ['bus', d.bus, d.field, nv];
  }
  snapshot(bus) {
    return { master: { ...this.buses[bus] }, sends: Object.fromEntries([...this.sends[bus]].map(([k, v]) => [k, { ...v }])) };
  }
  summary() {
    return {
      sources: [...this.sources.values()].map((s) => ({ ...s })),
      buses: this.buses.slice(1).map((b) => ({ idx: b.idx, name: b.name, color: b.color, width: b.width, mono: b.mono })),
    };
  }
}

export class Engine {
  /**
   * @param {object} o
   * @param {object} o.transport      transporte UDP real (nativo/Electron/Node) ou null (navegador puro)
   * @param {() => object} o.simTransport fábrica do transporte em memória (simulador)
   * @param {{get(k):any,set(k,v):void}} o.storage
   */
  constructor({ transport, simTransport, storage }) {
    this.real = transport;
    this.simFactory = simTransport;
    this.storage = storage;
    this.t = null; // transporte em uso
    this.host = null;
    this.mock = false;
    this.link = 'idle';
    this.info = null;
    this.store = new Store();
    this.bus = null;
    this.lock = null;
    this.pending = new Map();
    this.queue = [];
    this.timers = [];
    this.lastRx = 0;
    this.discovered = null;
    this.resyncing = false;
    this.stats = { tx: 0, rx: 0, lastFrom: null };
    this.udpPort = pickUdpPort();
    // Medidores reais (beta): desligados por padrão para a conexão ficar idêntica à que já funcionava.
    this.realMeters = !!storage.get('realMeters', false);
    this.meterState = null; // null | 'connecting' | 'on'
    this.meterTimer = null;
    this.meterLastTry = 0;
    this.meterError = null;
    this.diagCollect = null;
    this.onMessage = () => {};
    this.salt = storage.get('salt', null) || Math.random().toString(36).slice(2);
    storage.set('salt', this.salt);
  }

  get hasNetwork() { return !!this.real; }

  // ------------------------------------------------------------------ saída para a UI
  out(m) { try { this.onMessage(m); } catch (e) { console.error(e); } }
  status() {
    this.out({ t: 'status', link: this.link, mock: this.mock, console: this.info, hasNetwork: this.hasNetwork, host: this.host, realMeters: this.realMeters });
  }
  emitOp(op) {
    if (!op) return;
    const [k] = op;
    if (k === 'send' && op[1] !== this.bus) return;
    if (k === 'bus' && op[1] !== this.bus && !['name', 'color', 'width', 'mono'].includes(op[2])) return;
    this.queue.push(op);
    if (!this.flushT) this.flushT = setTimeout(() => { this.flushT = null; const ops = this.queue; this.queue = []; if (ops.length) this.out({ t: 'p', ops }); }, FLUSH_MS);
  }
  full() {
    this.out({ t: 'summary', ...this.store.summary() });
    if (this.bus) this.out({ t: 'busState', bus: this.bus, ...this.store.snapshot(this.bus) });
  }

  // ------------------------------------------------------------------ entrada da UI
  post(m) {
    try { this.handle(m); } catch (e) {
      this.out({ t: 'err', msg: e instanceof UnsafeWriteError ? 'Comando bloqueado (isolamento do PA)' : e.message });
    }
  }

  handle(m) {
    switch (m.t) {
      case 'hello': {
        if (m.lockHash && m.lockBus >= 1 && m.lockBus <= NUM_BUS) this.lock = { bus: Number(m.lockBus), hash: m.lockHash };
        this.status();
        this.out({ t: 'summary', ...this.store.summary() });
        this.out({ t: 'lock', bus: this.lock?.bus ?? null, hash: this.lock?.hash ?? null });
        if (this.lock) this.select(this.lock.bus);
        const last = this.storage.get('lastConsole', null);
        if (last && !this.t) void this.connect(last);
        return;
      }
      case 'select': {
        const b = Number(m.bus);
        if (this.lock && this.lock.bus !== b) throw new Error(`Aparelho travado no B${this.lock.bus}. Destrave com o PIN.`);
        if (!(b >= 1 && b <= NUM_BUS)) throw new Error('Bus inválido');
        this.select(b);
        return;
      }
      case 'send': {
        const bus = this.requireBus(m.bus);
        const src = parseSrcId(String(m.src));
        if (!src) throw new Error('Canal inválido');
        const path = { lvl: P.sendLvl, on: P.sendOn, pan: P.sendPan, mode: P.sendMode }[m.field]?.(src.kind, src.idx, bus);
        if (m.field === 'mode' && !['PRE', 'POST'].includes(String(m.v))) throw new Error('Modo inválido (use PRE ou POST)');
        if (!path) throw new Error('Campo inválido');
        this.write(path, m.v);
        return;
      }
      case 'master': {
        const bus = this.requireBus(m.bus);
        const path = { lvl: P.busFdr, mute: P.busMute }[m.field]?.(bus);
        if (!path) throw new Error('Campo inválido');
        this.write(path, m.v);
        return;
      }
      case 'lock': {
        if (!/^\d{4}$/.test(String(m.pin))) throw new Error('PIN deve ter 4 dígitos');
        if (!this.bus) throw new Error('Selecione um bus para travar');
        this.lock = { bus: this.bus, hash: hashPin(m.pin, this.salt) };
        this.out({ t: 'lock', ...this.lock });
        return;
      }
      case 'unlock': {
        if (!this.lock) return this.out({ t: 'lock', bus: null, hash: null });
        if (hashPin(String(m.pin), this.salt) !== this.lock.hash) throw new Error('PIN incorreto');
        this.lock = null;
        this.out({ t: 'lock', bus: null, hash: null });
        return;
      }
      case 'discover': {
        void this.discover().then((list) => this.out({ t: 'consoles', list }));
        return;
      }
      case 'connect': {
        if (this.lock) throw new Error('Destrave o aparelho para trocar de console');
        const target = m.sim ? 'sim' : String(m.ip || '').trim();
        if (target !== 'sim' && !/^(\d{1,3}\.){3}\d{1,3}$/.test(target)) throw new Error('IP inválido');
        void this.connect(target);
        return;
      }
      case 'realMeters': {
        this.realMeters = !!m.on;
        this.storage.set('realMeters', this.realMeters);
        this.status();
        // reabre a conexão para aplicar (porta UDP fixa + TCP só quando ligado)
        if (this.host && !this.mock && this.t) void this.connect(this.host);
        return;
      }
      case 'diag': {
        void this.diagnose(String(m.ip || this.host || '').trim()).then((r) => this.out({ t: 'diag', ...r }));
        return;
      }
      case 'disconnect': {
        if (this.lock) throw new Error('Destrave o aparelho primeiro');
        this.storage.set('lastConsole', null);
        void this.disconnect();
        return;
      }
    }
  }

  requireBus(bus) {
    const b = Number(bus);
    if (this.lock && this.lock.bus !== b) throw new Error(`Aparelho travado no B${this.lock.bus}`);
    if (this.bus !== b) throw new Error('Selecione o bus antes');
    if (!this.t) throw new Error('Nenhuma console conectada');
    return b;
  }

  select(b) {
    const changed = this.bus !== b;
    this.bus = b;
    if (changed && this.meterState === 'on') this.t?.tcpSend?.(meterRequest(this.udpPort, b));
    this.out({ t: 'busState', bus: b, ...this.store.snapshot(b) });
  }

  write(path, v) {
    const d = assertWritable(path); // ISOLAMENTO DO PA: lança se não for envio/master do bus
    let arg;
    if (d.type === 's') arg = { type: 's', value: String(v) };
    else if (d.type === 'i') arg = { type: 'i', value: v === true || (v !== false && Number(v) !== 0) ? 1 : 0 };
    else {
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error('Valor inválido');
      arg = { type: 'f', value: d.kind === 'send' && d.field === 'pan' ? Math.max(-100, Math.min(100, n)) : clampDb(n) };
    }
    this.pending.set(path, arg);
    if (!this.throttleT) this.throttleT = setTimeout(() => this.flushWrites(), THROTTLE_MS);
    this.emitOp(this.store.apply(d, arg.value)); // otimista
  }

  flushWrites() {
    this.throttleT = null;
    const batch = [...this.pending];
    this.pending.clear();
    for (const [addr, arg] of batch) this.raw(addr, [arg]);
  }

  // ------------------------------------------------------------------ rede
  raw(address, args = []) {
    if (this.t && this.host) { this.stats.tx++; this.t.send(encodeMessage(address, args), this.host, OSC_PORT); }
  }

  setLink(s) {
    if (this.link === s) return;
    this.link = s;
    this.status();
  }

  async disconnect() {
    this.stopMeters();
    this.timers.forEach(clearInterval);
    this.timers = [];
    if (this.t) { try { await this.t.close(); } catch { /* ignore */ } }
    this.t = null;
    this.host = null;
    this.info = null;
    this.mock = false;
    this.setLink('idle');
    this.status();
  }

  async connect(target) {
    await this.disconnect();
    const sim = target === 'sim';
    if (!sim && !this.real) {
      this.out({ t: 'err', msg: 'Este navegador não acessa a rede da mesa. Use o app instalado ou o modo simulador.' });
      return;
    }
    this.t = sim ? this.simFactory() : this.real;
    this.mock = sim;
    this.host = sim ? '127.0.0.1' : target;
    this.store = new Store();
    this.setLink('connecting');
    this.storage.set('lastConsole', target);
    try {
      if (sim) await this.t.open((bytes, addr, port) => this.onPacket(bytes, addr, port));
      else await this.openReal();
    } catch (e) {
      this.out({ t: 'err', msg: `Falha ao abrir a rede: ${e.message || e}` });
      this.setLink('offline');
      return;
    }
    this.timers.push(setInterval(() => this.raw(SUBSCRIBE), SUBSCRIBE_EVERY));
    this.timers.push(setInterval(() => this.keepAlive(), KEEPALIVE_EVERY));
    this.raw(SUBSCRIBE);
    this.keepAlive();
    this.t.send(textBytes('WING?'), this.host, DISC_PORT); // identifica nome/modelo/firmware
    this.full();
  }

  /** Abre o UDP real numa porta conhecida (tenta outras se estiver ocupada). */
  async openReal() {
    const h = (bytes, addr, port) => this.onPacket(bytes, addr, port);
    if (!this.realMeters) { this.udpPort = 0; await this.real.open(h, { port: 0 }); return; }
    if (!this.udpPort) this.udpPort = pickUdpPort();
    for (let i = 0; i < 3; i++) {
      try { await this.real.open(h, { port: this.udpPort }); return; } catch { this.udpPort = pickUdpPort(); }
    }
    this.udpPort = 0; // sem porta fixa: funciona, mas sem medidores reais
    await this.real.open(h, { port: 0 });
  }

  // ---------------- medidores reais (protocolo nativo, TCP 2222 canal 3)
  async startMeters() {
    const t = this.t;
    if (!this.realMeters || this.mock || !t?.tcpConnect || this.meterState || !this.udpPort) return;
    this.meterState = 'connecting';
    this.meterLastTry = Date.now();
    try {
      await t.tcpConnect(this.host, NATIVE_PORT, () => this.stopMeters(false));
      if (this.t !== t) return;
      t.tcpSend(meterRequest(this.udpPort, this.bus));
      this.meterState = 'on';
      this.meterError = null;
      this.meterTimer = setInterval(() => t.tcpSend(meterRenew()), METER_RENEW_MS);
    } catch (e) {
      this.meterState = null;
      this.meterError = e?.message || String(e);
    }
  }

  stopMeters(close = true) {
    clearInterval(this.meterTimer);
    this.meterTimer = null;
    if (close && this.meterState) void this.t?.tcpClose?.();
    this.meterState = null;
  }

  keepAlive() {
    if (this.link === 'online' && !this.mock && !this.meterState && Date.now() - this.meterLastTry > METER_RETRY_MS) void this.startMeters();
    const silent = Date.now() - this.lastRx;
    if (this.link === 'online' && silent > OFFLINE_AFTER) this.setLink('reconnecting');
    this.raw('/bus/1/name'); // "ping" que sempre gera resposta
    if (this.link !== 'online') this.raw(SUBSCRIBE);
  }

  onPacket(bytes, addr, port) {
    this.stats.rx++;
    this.stats.lastFrom = `${addr}:${port ?? '?'}`;
    if (bytes[0] === 0x00) {
      const mt = parseMeterPacket(bytes);
      if (mt && this.bus) this.out({ t: 'm', l: mt.l, r: mt.r, ch: mt.ch });
      return;
    }
    if (this.diagCollect) this.diagCollect.push({ addr, port, bytes: bytes.slice(0, 512) });
    if (bytes[0] === 0x57 /* 'W' */) {
      const info = parseDiscovery(bytesText(bytes), addr);
      if (!info) return;
      if (this.discovered) this.discovered.set(info.ip, info);
      if ((this.mock && addr === '127.0.0.1') || (!this.mock && (addr === this.host || info.ip === this.host))) { this.info = info; this.status(); }
      return;
    }
    let msgs;
    try { msgs = decodePacket(bytes); } catch { return; }
    if (this.mock ? false : addr && addr !== this.host) return; // ignora outras consoles
    this.lastRx = Date.now();
    if (this.link !== 'online') {
      this.setLink('online');
      void this.resync();
      if (!this.mock) void this.startMeters();
    }
    for (const m of msgs) {
      if (m.address === '/$mock/meters') {
        if (!this.bus) continue;
        const l = m.args[(this.bus - 1) * 2]?.value, r = m.args[(this.bus - 1) * 2 + 1]?.value;
        let ch;
        if (m.args.length >= 32 + N_CH + N_AUX) {
          ch = {};
          for (let i = 0; i < N_CH; i++) ch[`ch.${i + 1}`] = m.args[32 + i].value;
          for (let j = 0; j < N_AUX; j++) ch[`aux.${j + 1}`] = m.args[32 + N_CH + j].value;
        }
        if (l !== undefined) this.out({ t: 'm', l, r, ch });
        continue;
      }
      const d = NODES.get(m.address);
      if (!d) continue;
      const v = d.type === 's' ? argString(m.args) : argNumber(m.args);
      if (v !== undefined) this.emitOp(this.store.apply(d, v));
    }
  }

  /** Consulta todos os nós em lotes (UDP não gosta de rajadas). */
  async resync() {
    if (this.resyncing) return;
    this.resyncing = true;
    try {
      const all = [...NODES.keys()];
      for (let i = 0; i < all.length; i += 40) {
        if (!this.t) return;
        for (const a of all.slice(i, i + 40)) this.raw(a);
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 150));
      this.full();
    } finally {
      this.resyncing = false;
    }
  }

  /**
   * Teste de rede: pergunta à mesa pela descoberta (2222) e pelo OSC (2223) e
   * relata o que voltou, com o conteúdo bruto das primeiras respostas.
   */
  async diagnose(ip) {
    const r = { ip, phoneNets: [], transport: this.real ? 'ok' : 'sem rede nativa', sent: [], discovery: [], osc: [], others: [], error: null };
    if (!this.real) return r;
    const t = this.real;
    const wasOpen = this.t === t;
    this.diagCollect = [];
    try {
      if (!wasOpen) await this.openReal();
      r.phoneNets = t.broadcastAddresses?.() || [];
      r.net = (await t.netInfo?.()) || null;
      await t.setBroadcast?.(true);
      const probe = textBytes('WING?');
      const targets = [...new Set([ip, ...r.phoneNets, '255.255.255.255'].filter(Boolean))];
      for (const dst of targets) { t.send(probe, dst, DISC_PORT); r.sent.push(`WING? → ${dst}:${DISC_PORT}`); }
      if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
        for (const a of ['/bus/1/name', '/ch/1/name', '/?']) { t.send(encodeMessage(a), ip, OSC_PORT); r.sent.push(`${a} → ${ip}:${OSC_PORT}`); }
      }
      await new Promise((res) => setTimeout(res, 2500));
    } catch (e) {
      r.error = e.message || String(e);
    } finally {
      const got = this.diagCollect || [];
      this.diagCollect = null;
      if (!wasOpen && this.t !== t) { try { await t.close(); } catch { /* ignore */ } }
      for (const g of got) {
        const from = `${g.addr}:${g.port ?? '?'}`;
        if (g.bytes[0] === 0x57) r.discovery.push(`${from} → ${bytesText(g.bytes).slice(0, 120)}`);
        else if (g.bytes[0] === 0x2f /* '/' */ || g.bytes[0] === 0x23 /* '#' */) {
          let text;
          try { text = decodePacket(g.bytes).map((m) => `${m.address} ${m.args.map((a) => JSON.stringify(a.value)).join(' ')}`).join(' | '); } catch { text = '(OSC ilegível)'; }
          r.osc.push(`${from} → ${text.slice(0, 160)}`);
        } else r.others.push(`${from} → ${g.bytes.length} bytes`);
      }
    }
    r.stats = { ...this.stats };
    r.meters = { state: this.meterState || 'desligado', port: this.udpPort, error: this.meterError };
    return r;
  }

  async discover() {
    if (!this.real) return [];
    this.discovered = new Map();
    const t = this.real;
    const wasOpen = this.t === t;
    try {
      if (!wasOpen) await this.openReal();
      await t.setBroadcast?.(true);
      const probe = textBytes('WING?');
      const targets = ['255.255.255.255', ...(t.broadcastAddresses?.() || [])];
      for (let k = 0; k < 2; k++) {
        for (const ip of targets) t.send(probe, ip, DISC_PORT);
        await new Promise((r) => setTimeout(r, 500));
      }
      await new Promise((r) => setTimeout(r, 600));
    } catch (e) {
      this.out({ t: 'err', msg: `Descoberta falhou: ${e.message || e}. Use o IP manual.` });
    } finally {
      if (!wasOpen && this.t !== t) { try { await t.close(); } catch { /* ignore */ } }
    }
    const list = [...this.discovered.values()];
    this.discovered = null;
    return list;
  }
}
