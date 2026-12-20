// Simulador de WING Rack independente de transporte.
// Usado pelo "Modo simulador" do app (em memória) e pelos testes (sobre UDP real).
// Extra exclusivo do simulador: "/$mock/meters" (32 floats dBFS: B1L,B1R..B16R).
import { decodePacket, encodeMessage, textBytes, bytesText } from './osc.js';
import { NODES, NUM_BUS, P, allSources } from './paths.js';

const CH_NAMES = [
  'BUMBO', 'CAIXA', 'HIHAT', 'TOM 1', 'TOM 2', 'SURDO', 'OH L', 'OH R',
  'BAIXO DI', 'GTR 1', 'GTR 2', 'VIOLAO', 'TECLA L', 'TECLA R', 'PIANO L', 'PIANO R',
  'SYNTH', 'PAD', 'SAX', 'TROMPETE', 'VOZ LIDER', 'VOZ 2', 'BACK 1', 'BACK 2',
  'BACK 3', 'CORO', 'PASTOR', 'MC', 'VOZ RES', 'CLICK', 'GUIA', 'PB L',
  'PB R', 'PERC', 'CAJON', 'TALKBACK', 'CH 37', 'CH 38', 'CH 39', 'CH 40',
];
const CH_COLORS = [1, 1, 1, 1, 1, 1, 1, 1, 3, 4, 4, 4, 5, 5, 5, 5, 5, 5, 6, 6, 8, 8, 9, 9, 9, 9, 10, 10, 8, 12, 12, 11, 11, 2, 2, 12, 0, 0, 0, 0];
const AUX_NAMES = ['REV VOZ', 'REV BAT', 'DELAY', 'PLATE', 'USB L/R', 'BT', 'AMB L/R', 'AUX 8'];
const BUS_NAMES = ['BATERA', 'BAIXISTA', 'TECLADIST', 'GUITARRA', 'VOZ LIDER', 'BACKS', 'P10 4', 'VIOLAO', 'SAX/METAL', 'PERCUSSAO', 'PASTOR', 'BUS 12', 'BUS 13', 'BUS 14', 'REC L/R', 'STREAM'];
const BUS_COLORS = [1, 3, 5, 4, 8, 9, 7, 4, 6, 2, 10, 0, 0, 0, 11, 11];
const STEREO = new Set([1, 3, 5, 6, 15, 16]);

export const SIM_INFO = { ip: '127.0.0.1', name: 'WING-RACK-SIM', model: 'wing-rack', serial: 'SIM0001', firmware: '3.1.0-sim' };

function seeded(seed) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}

export class WingSim {
  /** emit(bytes, clientKey, fromPort) — envia uma resposta ao cliente. */
  constructor({ emit, chaos = false, meters = true, host = '127.0.0.1' }) {
    this.emit = emit;
    this.values = new Map();
    this.subs = new Map(); // clientKey → expira em
    this.rxSets = 0;
    this.timers = [];
    this.opts = { chaos, meters, host };
    this.seed();
  }

  seed() {
    const rnd = seeded(42);
    for (const s of allSources()) {
      const name = s.kind === 'ch' ? CH_NAMES[s.idx - 1] : AUX_NAMES[s.idx - 1];
      // Como na mesa real: o nome próprio do canal fica vazio e o nome exibido vem da fonte ($name).
      this.values.set(P.srcName(s.kind, s.idx), '');
      this.values.set(P.srcDName(s.kind, s.idx), name);
      this.values.set(P.srcCol(s.kind, s.idx), 0);
      this.values.set(P.srcDCol(s.kind, s.idx), s.kind === 'ch' ? CH_COLORS[s.idx - 1] : 7);
      const unused = s.kind === 'ch' && s.idx >= 37;
      for (let b = 1; b <= NUM_BUS; b++) {
        const r = rnd();
        this.values.set(P.sendLvl(s.kind, s.idx, b), unused || r < 0.2 ? -144 : Math.round((-30 + r * 32) * 10) / 10);
        this.values.set(P.sendOn(s.kind, s.idx, b), rnd() < 0.1 ? 0 : 1);
        this.values.set(P.sendPan(s.kind, s.idx, b), /L$/.test(name) ? -60 : /R$/.test(name) ? 60 : 0);
        this.values.set(P.sendMode(s.kind, s.idx, b), s.kind === 'aux' ? 'POST' : 'PRE');
      }
    }
    for (let b = 1; b <= NUM_BUS; b++) {
      this.values.set(P.busName(b), BUS_NAMES[b - 1]);
      this.values.set(P.busCol(b), BUS_COLORS[b - 1]);
      this.values.set(P.busFdr(b), b === 7 ? -3 : 0);
      this.values.set(P.busMute(b), 0);
      this.values.set(P.busWidth(b), 100);
      this.values.set(P.busMono(b), STEREO.has(b) ? 0 : 1);
      this.values.set(P.busTrim(b), 0);
      this.values.set(P.busComp(b), b <= 6 ? 1 : 0);
    }
  }

  start() {
    if (this.opts.meters) this.timers.push(setInterval(() => this.sendMeters(), 50));
    if (this.opts.chaos) this.timers.push(setInterval(() => this.engineerMoves(), 7000));
  }
  stop() { this.timers.forEach(clearInterval); this.timers = []; }

  /** Pacote recebido pela "console" na porta destPort (2222 descoberta, 2223 OSC). */
  handle(bytes, destPort, client) {
    if (destPort === 2222 || bytesText(bytes.subarray(0, 5)) === 'WING?') {
      if (bytesText(bytes).startsWith('WING?')) {
        const i = SIM_INFO;
        this.emit(textBytes(`WING,${this.opts.host},${i.name},${i.model},${i.serial},${i.firmware}`), client, 2222);
      }
      return;
    }
    let msgs;
    try { msgs = decodePacket(bytes); } catch { return; }
    for (const m of msgs) {
      if (m.address === '/*S') { this.subs.set(client, Date.now() + 10000); continue; }
      if (m.args.length === 0) { this.reply(m.address, client); continue; }
      if (!this.values.has(m.address)) continue;
      this.rxSets++;
      this.values.set(m.address, m.args[0].value);
      this.broadcast(m.address);
    }
  }

  argsFor(address, v) {
    if (typeof v === 'string') return [{ type: 's', value: v }];
    const d = NODES.get(address);
    const text = d && d.kind === 'send' && d.field === 'lvl' && v <= -144 ? '-oo' : String(v);
    const norm = d && d.type === 'f' ? Math.max(0, Math.min(1, (v + 144) / 154)) : v;
    return [{ type: 's', value: text }, { type: 'f', value: norm }, { type: d?.type === 'i' ? 'i' : 'f', value: v }];
  }

  reply(address, client) {
    const v = this.values.get(address);
    if (v !== undefined) this.emit(encodeMessage(address, this.argsFor(address, v)), client, 2223);
  }

  broadcast(address) {
    const now = Date.now();
    for (const [c, until] of this.subs) {
      if (until < now) this.subs.delete(c);
      else this.reply(address, c);
    }
  }

  engineerMoves() {
    const s = allSources().filter((x) => x.kind === 'ch' && x.idx < 37)[Math.floor(Math.random() * 36)];
    const a = P.sendLvl(s.kind, s.idx, 1 + Math.floor(Math.random() * NUM_BUS));
    const cur = Number(this.values.get(a));
    this.values.set(a, Math.max(-40, Math.min(5, (cur <= -144 ? -20 : cur) + (Math.random() * 6 - 3))));
    this.broadcast(a);
  }

  sendMeters() {
    if (!this.subs.size) return;
    const t = Date.now() / 1000;
    const out = [];
    for (let b = 1; b <= NUM_BUS; b++) {
      let energy = 0;
      for (const s of allSources()) {
        const lvl = Number(this.values.get(P.sendLvl(s.kind, s.idx, b)));
        if (!this.values.get(P.sendOn(s.kind, s.idx, b)) || lvl <= -90) continue;
        energy += Math.pow(10, (lvl - 24) / 10) * (0.25 + 0.75 * Math.abs(Math.sin(t * (1.3 + (s.idx % 7) * 0.37) + s.idx)));
      }
      const fdr = Number(this.values.get(P.busFdr(b)));
      let db = energy > 0 ? 10 * Math.log10(energy) + fdr : -120;
      if (Number(this.values.get(P.busMute(b))) || fdr <= -144) db = -120;
      const l = Math.min(3, db + Math.random() * 2);
      const r = !Number(this.values.get(P.busMono(b))) ? Math.min(3, db + Math.random() * 2 - 1) : l;
      out.push({ type: 'f', value: l }, { type: 'f', value: r });
    }
    // Nível de cada canal (sinal na entrada, independe do envio)
    for (const s of allSources()) {
      const unused = s.kind === 'ch' && s.idx >= 37;
      const db = unused ? -120 : -36 + 30 * Math.abs(Math.sin(t * (0.9 + (s.idx % 5) * 0.31) + s.idx * 1.7)) + Math.random() * 3;
      out.push({ type: 'f', value: Math.min(2, db) });
    }
    const msg = encodeMessage('/$mock/meters', out);
    for (const c of this.subs.keys()) this.emit(msg, c, 2223);
  }
}
