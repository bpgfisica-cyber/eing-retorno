// Mapa ÚNICO de endereços da árvore de nós da WING usados pelo app.
// Se algum endereço diferir no seu firmware, ajuste SOMENTE aqui.
// Itens marcados com "VERIFICAR" foram inferidos e devem ser conferidos
// na própria console (ex.: com um cliente OSC enviando a consulta sem argumentos).

export const NUM_CH = 40;
export const NUM_AUX = 8;
export const NUM_BUS = 16;


export const P = {
  srcName: (k, i) => `/${k}/${i}/name`,
  srcCol: (k, i) => `/${k}/${i}/col`,
  // Nome/cor como aparecem na mesa: herdam da fonte (entrada) ligada ao canal. Somente leitura.
  srcDName: (k, i) => `/${k}/${i}/$name`,
  srcDCol: (k, i) => `/${k}/${i}/$col`,
  sendLvl: (k, i, b) => `/${k}/${i}/send/${b}/lvl`,
  sendOn: (k, i, b) => `/${k}/${i}/send/${b}/on`,
  sendPan: (k, i, b) => `/${k}/${i}/send/${b}/pan`,
  sendMode: (k, i, b) => `/${k}/${i}/send/${b}/mode`, // VERIFICAR (PRE/POST)
  busName: (b) => `/bus/${b}/name`,
  busCol: (b) => `/bus/${b}/col`,
  busFdr: (b) => `/bus/${b}/fdr`,
  busMute: (b) => `/bus/${b}/mute`,
  busWidth: (b) => `/bus/${b}/wid`, // largura estéreo -150..150
  busMono: (b) => `/bus/${b}/busmono`, // 1 = bus mono (oculta o PAN)
  busTrim: (b) => `/bus/${b}/in/set/trim`, // VERIFICAR
  busComp: (b) => `/bus/${b}/dyn/on`, // VERIFICAR
};

/** Descritor de um nó conhecido: o que ele representa no estado e se é gravável. */

export function srcId(k, i) {
  return `${k}.${i}`;
}

export function parseSrcId(id) {
  const m = /^(ch|aux)\.(\d+)$/.exec(id);
  if (!m) return null;
  const kind = m[1];
  const idx = Number(m[2]);
  const max = kind === 'ch' ? NUM_CH : NUM_AUX;
  if (idx < 1 || idx > max) return null;
  return { kind, idx };
}

export function allSources() {
  const out = [];
  for (let i = 1; i <= NUM_CH; i++) out.push({ kind: 'ch', idx: i, id: srcId('ch', i) });
  for (let i = 1; i <= NUM_AUX; i++) out.push({ kind: 'aux', idx: i, id: srcId('aux', i) });
  return out;
}

/** Tabela endereço → descritor, gerada uma vez a partir de P. */
export const NODES = (() => {
  const m = new Map();
  for (const s of allSources()) {
    m.set(P.srcName(s.kind, s.idx), { kind: 'srcName', src: s.id, type: 's', writable: false });
    m.set(P.srcCol(s.kind, s.idx), { kind: 'srcCol', src: s.id, type: 'i', writable: false });
    m.set(P.srcDName(s.kind, s.idx), { kind: 'srcName', src: s.id, type: 's', writable: false });
    m.set(P.srcDCol(s.kind, s.idx), { kind: 'srcCol', src: s.id, type: 'i', writable: false });
    for (let b = 1; b <= NUM_BUS; b++) {
      m.set(P.sendLvl(s.kind, s.idx, b), { kind: 'send', src: s.id, bus: b, field: 'lvl', type: 'f', writable: true });
      m.set(P.sendOn(s.kind, s.idx, b), { kind: 'send', src: s.id, bus: b, field: 'on', type: 'i', writable: true });
      m.set(P.sendPan(s.kind, s.idx, b), { kind: 'send', src: s.id, bus: b, field: 'pan', type: 'f', writable: true });
      m.set(P.sendMode(s.kind, s.idx, b), { kind: 'send', src: s.id, bus: b, field: 'mode', type: 's', writable: true });
    }
  }
  for (let b = 1; b <= NUM_BUS; b++) {
    m.set(P.busName(b), { kind: 'bus', bus: b, field: 'name', type: 's', writable: false });
    m.set(P.busCol(b), { kind: 'bus', bus: b, field: 'color', type: 'i', writable: false });
    m.set(P.busFdr(b), { kind: 'bus', bus: b, field: 'lvl', type: 'f', writable: true });
    m.set(P.busMute(b), { kind: 'bus', bus: b, field: 'mute', type: 'i', writable: true });
    m.set(P.busWidth(b), { kind: 'bus', bus: b, field: 'width', type: 'f', writable: false });
    m.set(P.busMono(b), { kind: 'bus', bus: b, field: 'mono', type: 'i', writable: false });
    m.set(P.busTrim(b), { kind: 'bus', bus: b, field: 'trim', type: 'f', writable: false });
    m.set(P.busComp(b), { kind: 'bus', bus: b, field: 'comp', type: 'i', writable: false });
  }
  return m;
})();

// ---------------------------------------------------------------------------
// ISOLAMENTO DO PA: guarda de escrita.
// Só passam endereços que (1) estão na tabela como graváveis E (2) casam com a
// lista branca abaixo E (3) não casam com a lista negra. Qualquer outra coisa
// lança erro antes de chegar ao socket.
// ---------------------------------------------------------------------------
const WRITE_ALLOW = [
  /^\/(ch|aux)\/\d{1,2}\/send\/\d{1,2}\/(lvl|on|pan|mode)$/,
  /^\/bus\/\d{1,2}\/(fdr|mute)$/,
];
const WRITE_DENY = [/^\/main\//, /^\/mtx\//, /\/gain\b/, /\/in\/set\/(g|trim)/, /^\/io\//, /\/route/i, /^\/cfg\//];

export class UnsafeWriteError extends Error {}

export function assertWritable(path) {
  const d = NODES.get(path);
  const allowed = WRITE_ALLOW.some((r) => r.test(path)) && !WRITE_DENY.some((r) => r.test(path));
  if (!d || !d.writable || !allowed) throw new UnsafeWriteError(`Escrita bloqueada: ${path}`);
  return d;
}

export const DB_MIN = -144; // -oo na WING
export const DB_MAX = 10;
export function clampDb(v) {
  if (!Number.isFinite(v)) return DB_MIN;
  return Math.max(DB_MIN, Math.min(DB_MAX, v));
}
