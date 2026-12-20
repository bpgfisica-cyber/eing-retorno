// WING Retorno — app de mixagem pessoal de in-ear (Android, iOS, computador).
// Conversa DIRETO com a WING pelo Wi-Fi do roteador: sem servidor, sem nuvem.
import { Engine } from './core/engine.js';
import { realTransport, simTransport, keepAwake, isAwake, platform } from './transports/index.js';

// Qualquer erro inesperado aparece na tela (em vez de o app "congelar" em silêncio).
function showFatal(msg) {
  const b = document.getElementById('banner');
  if (!b) return;
  b.hidden = false; b.className = 'banner bad'; b.textContent = `Erro: ${msg}`;
}
window.addEventListener('error', (e) => showFatal(e.message || 'desconhecido'));
window.addEventListener('unhandledrejection', (e) => showFatal(e.reason?.message || String(e.reason)));

// ---------------------------------------------------------------- utilidades
const $ = (s, r = document) => r.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k));
  return el;
};
const LS = {
  get(k, d) { try { const v = localStorage.getItem('wingmon.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('wingmon.' + k, JSON.stringify(v)); } catch { /* modo privado */ } },
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Paleta aproximada das 12 cores da WING (índice 0 = sem cor).
const COLORS = ['#5b6170', '#7d8ca8', '#3d7bff', '#2a4dbb', '#21c7c0', '#2fbf4a', '#8aa128', '#f2d21b', '#ff8a1f', '#ff3b30', '#ff6f91', '#d054e6', '#9b7bd6'];
const color = (i) => COLORS[i] || COLORS[0];
// Paleta para personalizar faders e o auxiliar (fica salva só neste aparelho; não muda a mesa).
const PALETTE = ['#ff3b30', '#ff8a1f', '#f2d21b', '#a6e22e', '#2fd16a', '#21c7c0', '#4fa3ff', '#3d5bff', '#9b7bd6', '#d054e6', '#ff6f91', '#ffffff', '#8b93a3'];
const FOLLOW = 'follow';
/** Cor do canal: a escolhida pelo músico ou a cor que vem da WING. */
function chColor(id) { return S.faderColors[id] || color(S.sources.get(id)?.color); }
/** Cor do auxiliar (bus): escolhida, a do último fader tocado (modo "acompanhar") ou a da WING. */
function busColor(idx) {
  const c = S.busColors[idx];
  if (c === FOLLOW) return S.lastTouchColor || color(S.buses.find((b) => b.idx === idx)?.color);
  return c || color(S.buses.find((b) => b.idx === idx)?.color ?? (S.master?.idx === idx ? S.master.color : 0));
}

// Lei de fader: posição 0..1 ↔ dB (-∞ .. +10), parecida com a da console.
const LAW = [[0, -144], [0.02, -80], [0.1, -50], [0.25, -30], [0.5, -10], [0.75, 0], [1, 10]];
function posToDb(p) {
  if (p <= 0.004) return -144;
  for (let i = 1; i < LAW.length; i++) {
    const [p1, d1] = LAW[i], [p0, d0] = LAW[i - 1];
    if (p <= p1) return Math.round((d0 + ((p - p0) / (p1 - p0)) * (d1 - d0)) * 10) / 10;
  }
  return 10;
}
function dbToPos(d) {
  if (d <= -144) return 0;
  for (let i = 1; i < LAW.length; i++) {
    const [p1, d1] = LAW[i], [p0, d0] = LAW[i - 1];
    if (d <= d1) return p0 + ((Math.max(d, d0) - d0) / (d1 - d0)) * (p1 - p0);
  }
  return 1;
}
const fmtDb = (d) => (d <= -144 ? '-∞' : (d > 0 ? '+' : '') + d.toFixed(1));
const isVoice = (name) => /VOZ|VOC|VOX|BACK|\bBV|LEAD|PASTOR|\bMC\b|CANT|CORO|CHOIR|LIDER/i.test(name);

// ---------------------------------------------------------------- estado
const S = {
  wsOpen: true, link: 'idle', mock: false, console: null, hasNetwork: true, host: null,
  sources: new Map(), buses: [],
  bus: null, master: null, sends: {},
  lock: { bus: LS.get('lockBus', null), hash: LS.get('lockHash', null) },
  tab: LS.get('tab', 'active'),
  fine: false,
  me: LS.get('me', []),
  groups: LS.get('groups', []),
  touching: new Map(), // chave → até quando ignorar eco do servidor
  faderColors: LS.get('faderColors', {}),
  busColors: LS.get('busColors', {}),
  lastTouchColor: null,
  chMeter: {}, chMeterAt: 0,
  view: 'connect',
};
let clientId = LS.get('clientId', null);
if (!clientId) { clientId = (crypto.randomUUID?.() || String(Math.random()).slice(2)); LS.set('clientId', clientId); }

// ---------------------------------------------------------------- motor (rede da mesa)
const engine = new Engine({ transport: realTransport(), simTransport, storage: LS });
engine.onMessage = (m) => onMsg(m);
S.wsOpen = true;
function send(obj) { engine.post(obj); }

// Envio de movimentos: no máximo 1 mensagem por quadro por controle (~16 ms).
const outbox = new Map();
let outboxRaf = 0;
function queue(key, obj) {
  outbox.set(key, obj);
  if (!outboxRaf) outboxRaf = requestAnimationFrame(() => { outboxRaf = 0; for (const o of outbox.values()) send(o); outbox.clear(); });
}

function onMsg(m) {
  switch (m.t) {
    case 'status':
      Object.assign(S, { link: m.link, mock: m.mock, console: m.console, hasNetwork: m.hasNetwork, host: m.host, realMeters: !!m.realMeters });
      if (m.link === 'idle') { S.bus = null; S.master = null; if (S.view === 'mixer' && !S.lock.bus) showView('connect'); }
      // Ao reconectar, volta direto para o último retorno usado neste aparelho.
      if (m.link === 'online' && !S.bus && !S.lock.bus && LS.get('lastBus', null)) send({ t: 'select', bus: LS.get('lastBus') });
      renderStatus();
      break;
    case 'summary':
      S.sources = new Map(m.sources.map((s) => [s.id, s]));
      S.buses = m.buses;
      renderConnect();
      if (S.bus) renderMixer();
      break;
    case 'busState':
      S.bus = m.bus; S.master = m.master; S.sends = m.sends;
      LS.set('lastBus', m.bus);
      showView('mixer');
      renderMixer();
      break;
    case 'p':
      for (const op of m.ops) applyOp(op);
      break;
    case 'm':
      meterIn(m.l, m.r, m.ch);
      break;
    case 'lock':
      S.lock = { bus: m.bus, hash: m.hash };
      LS.set('lockBus', m.bus); LS.set('lockHash', m.hash);
      renderLock();
      renderConnect();
      break;
    case 'consoles':
      renderConsoles(m.list);
      break;
    case 'diag':
      showDiag(m);
      break;
    case 'err':
      toast(m.msg);
      break;
  }
}

function applyOp(op) {
  const [kind] = op;
  if (kind === 'src') {
    const s = S.sources.get(op[1]); if (!s) return;
    s[op[2]] = op[3];
    strips.get(op[1])?.refresh();
  } else if (kind === 'send') {
    const [, bus, id, field, v] = op;
    if (bus !== S.bus) return;
    if (isTouching(`s:${id}:${field}`)) return;
    const st = S.sends[id]; if (!st) return;
    st[field] = v;
    strips.get(id)?.refresh();
    for (const g of groupStrips) g.refresh();
  } else if (kind === 'bus') {
    const [, bus, field, v] = op;
    const b = S.buses.find((x) => x.idx === bus);
    if (b && field in b) b[field] = v;
    if (bus === S.bus && S.master && !isTouching(`m:${field}`)) {
      S.master[field] = v;
      if (field === 'mono') renderMixer(); else renderMaster();
      if (field === 'name' || field === 'color') renderBusChip();
    }
    if (field === 'name' || field === 'color') renderConnect();
  }
}
const isTouching = (k) => (S.touching.get(k) || 0) > performance.now();
const touch = (k, ms = 1e9) => S.touching.set(k, performance.now() + ms);
const release = (k) => S.touching.set(k, performance.now() + 400);

// ---------------------------------------------------------------- comandos
function setSend(id, field, v) {
  const st = S.sends[id]; if (!st) return;
  st[field] = v;
  queue(`s:${id}:${field}`, { t: 'send', bus: S.bus, src: id, field, v });
}
function setMaster(field, v) {
  S.master[field] = v;
  queue(`m:${field}`, { t: 'master', bus: S.bus, field, v });
}

// ---------------------------------------------------------------- fader genérico
const TICKS = [10, 5, 0, -5, -10, -20, -30, -50];
function makeFader({ get, set, key, display = fmtDb, toPos = dbToPos, fromPos = posToDb, ticks = true, meter = false }) {
  const fill = h('div', { class: 'fill' });
  const cap = h('div', { class: 'cap' });
  const meterLv = meter ? h('div', { class: 'lv' }) : null;
  const el = h('div', { class: 'fader' + (meter ? ' has-meter' : '') },
    h('div', { class: 'track' }, fill),
    meter ? h('div', { class: 'ch-meter' }, meterLv) : null,
    ticks ? h('div', { class: 'ticks' }, TICKS.map((t) => h('span', { class: t === 0 ? 'zero' : '', style: `bottom:${dbToPos(t) * 100}%` }))) : null,
    cap);
  const readout = h('div', { class: 'db' });
  let drag = null;
  const render = () => {
    const p = toPos(get());
    fill.style.height = `${p * 100}%`;
    cap.style.bottom = `calc(${p} * (100% - var(--cap, 34px)))`;
    readout.textContent = display(get());
  };
  // O fader só "pega" com movimento claramente VERTICAL. Gesto lateral ou diagonal é rolagem
  // (feita pelo próprio app, ver setupStripScroll) e tem prioridade.
  el.addEventListener('pointerdown', (e) => {
    if (drag) return;
    wakeUp();
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, y: e.clientY, p: toPos(get()), start: get(), hgt: Math.max(40, el.clientHeight - (cap.offsetHeight || 34)), active: false };
  });
  const activate = (e) => {
    drag.active = true;
    drag.y = e.clientY; // começa do ponto atual: sem salto
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    el.classList.add('active');
    touch(key());
    el.dispatchEvent(new CustomEvent('fstart'));
  };
  el.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.active) {
      if (G.mode === 'scroll') { drag = null; return; }
      const dx = Math.abs(e.clientX - drag.x0), dy = Math.abs(e.clientY - drag.y0);
      if (!G.mode && dy > 10 && dy > dx * 1.4) { G.mode = 'fader'; activate(e); }
      else return;
    }
    // Movimento RELATIVO: tocar no fader nunca faz o volume pular.
    const sens = S.fine ? 0.2 : 1;
    const p = clamp(drag.p + ((drag.y - e.clientY) / drag.hgt) * sens, 0, 1);
    set(fromPos(p));
    render();
  });
  const end = (e, cancelled = false) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (!d.active) return;
    if (cancelled && Math.abs(get() - d.start) > 0.05) { set(d.start); render(); } // virou rolagem: desfaz
    el.classList.remove('active');
    release(key());
    el.dispatchEvent(new CustomEvent('fend'));
  };
  el.addEventListener('pointerup', (e) => end(e));
  el.addEventListener('pointercancel', (e) => end(e, true));
  // só a perda de captura do PRÓPRIO fader encerra (a do elemento interno tocado sobe até aqui)
  el.addEventListener('lostpointercapture', (e) => { if (e.target === el) end(e); });
  return { el, readout, render, meterLv };
}

function makePan(id) {
  const dot = h('div', { class: 'dot' });
  const lbl = h('div', { class: 'lbl' });
  const el = h('div', { class: 'pan' }, h('div', { class: 'mid' }), dot, lbl);
  let drag = null, lastTap = 0;
  const key = `s:${id}:pan`;
  const render = () => {
    const v = S.sends[id]?.pan ?? 0;
    dot.style.left = `${50 + v / 2}%`;
    lbl.textContent = v === 0 ? 'C' : v < 0 ? `L${Math.round(-v)}` : `R${Math.round(v)}`;
  };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const now = performance.now();
    if (now - lastTap < 300) { setSend(id, 'pan', 0); render(); lastTap = 0; return; } // toque duplo = centro
    lastTap = now;
    drag = { id: e.pointerId, x: e.clientX, v: S.sends[id].pan, w: el.clientWidth };
    touch(key);
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const sens = S.fine ? 0.25 : 1;
    const v = Math.round(clamp(drag.v + ((e.clientX - drag.x) / drag.w) * 200 * sens, -100, 100));
    setSend(id, 'pan', v);
    render();
  });
  const end = () => { if (drag) { drag = null; release(key); } };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  return { el, render };
}

// ---------------------------------------------------------------- rolagem lateral (feita pelo app)
// Um gesto por vez: quem "reivindicar" primeiro (fader = vertical, rolagem = lateral/diagonal) fica com ele.
const G = { id: null, mode: null };
function setupStripScroll(box) {
  let st = null; // { id, x0, y0, s0, lastX, lastT, v }
  let inertia = 0;
  let suppressClickUntil = 0;
  const stopInertia = () => { cancelAnimationFrame(inertia); inertia = 0; };
  box.addEventListener('pointerdown', (e) => {
    stopInertia();
    G.id = e.pointerId;
    G.mode = e.target.closest('.pan') ? 'pan' : null; // o PAN é horizontal: não rola
    st = { id: e.pointerId, x0: e.clientX, y0: e.clientY, s0: box.scrollLeft, lastX: e.clientX, lastT: performance.now(), v: 0 };
  }, true);
  box.addEventListener('pointermove', (e) => {
    if (!st || e.pointerId !== st.id) return;
    const dx = e.clientX - st.x0, dy = e.clientY - st.y0;
    if (!G.mode) {
      // diagonal conta como rolagem (polegar faz arco)
      if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 0.7) {
        G.mode = 'scroll';
        st.x0 = e.clientX; st.s0 = box.scrollLeft;
        try { box.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      } else return;
    }
    if (G.mode !== 'scroll') return;
    box.scrollLeft = st.s0 - (e.clientX - st.x0);
    const now = performance.now();
    const dt = Math.max(1, now - st.lastT);
    st.v = 0.8 * ((st.lastX - e.clientX) / dt) + 0.2 * st.v; // px/ms
    st.lastX = e.clientX; st.lastT = now;
  });
  const end = (e) => {
    if (!st || e.pointerId !== st.id) return;
    const wasScroll = G.mode === 'scroll';
    let v = performance.now() - st.lastT > 80 ? 0 : st.v;
    st = null;
    G.mode = null; G.id = null;
    if (!wasScroll) return;
    suppressClickUntil = performance.now() + 350; // soltar depois de rolar não aperta botão
    let last = performance.now();
    const step = (t) => {
      const dt = t - last; last = t;
      box.scrollLeft += v * dt;
      v *= Math.pow(0.94, dt / 16);
      if (Math.abs(v) > 0.02) inertia = requestAnimationFrame(step); else inertia = 0;
    };
    if (Math.abs(v) > 0.05) inertia = requestAnimationFrame(step);
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  box.addEventListener('click', (e) => {
    if (performance.now() < suppressClickUntil) { e.stopPropagation(); e.preventDefault(); }
  }, true);
}

// ---------------------------------------------------------------- strips
const strips = new Map();
let groupStrips = [];

function srcLabel(s) { return s.kind === 'ch' ? `CH ${s.idx}` : `AUX ${s.idx}`; }

function makeStrip(id, { me = false } = {}) {
  const src = S.sources.get(id);
  const st = () => S.sends[id];
  const name = h('div', { class: 'nm' });
  const num = h('div', { class: 'num' }, srcLabel(src));
  const star = h('button', { class: 'star', 'aria-label': 'Meu canal', onclick: () => toggleMe(id) }, '★');
  const head = h('div', { class: 'head' }, num, name, star);
  const badge = h('button', { class: 'badge', onclick: () => toggleSendMode(id) });
  const badges = h('div', { class: 'badges' }, badge);
  const stereo = !!S.master && !S.master.mono;
  const pan = stereo ? makePan(id) : null;
  const fader = makeFader({ get: () => st().lvl, set: (v) => setSend(id, 'lvl', v), key: () => `s:${id}:lvl`, meter: true });
  name.addEventListener('click', () => pickFaderColor(id));
  fader.el.addEventListener('fstart', () => { S.lastTouchColor = chColor(id); if (S.busColors[S.bus] === FOLLOW) applyBusColor(); });
  const onBtn = h('button', { class: 'onbtn', onclick: () => { setSend(id, 'on', !st().on); refresh(); } });
  const el = h('div', { class: 'strip' + (me ? ' me' : ''), 'data-id': id }, head, badges, pan?.el, fader.el, fader.readout, onBtn);
  function refresh() {
    const s = S.sources.get(id);
    el.style.setProperty('--c', chColor(id));
    head.style.setProperty('--c', chColor(id));
    name.textContent = s.name;
    star.classList.toggle('on', S.me.includes(id));
    const mode = (st().mode || 'POST').toUpperCase();
    badge.textContent = mode.startsWith('PRE') ? 'PRE' : 'POST';
    badge.className = 'badge' + (mode.startsWith('PRE') ? ' pre' : '');
    onBtn.textContent = st().on ? 'ON' : 'MUTE';
    onBtn.classList.toggle('muted', !st().on);
    el.classList.toggle('off', !st().on);
    fader.render();
    pan?.render();
  }
  refresh();
  return { el, refresh, meterLv: fader.meterLv, meterDb: -120 };
}

/** Grupo local tipo MCA / "More Me": um fader mestre move vários envios juntos (relativo). */
function makeGroupStrip(g) {
  const members = () => g.members.filter((id) => S.sends[id]);
  let snap = null;
  const OFF_MIN = -30, OFF_MAX = 10;
  const fader = makeFader({
    key: () => `g:${g.id}`,
    get: () => g.offset || 0,
    set: (v) => {
      g.offset = v;
      if (!snap) return;
      const delta = v - snap.offset;
      for (const [id, lvl] of snap.lvls) {
        if (lvl <= -144) continue; // não ressuscita canal em -∞
        setSend(id, 'lvl', clamp(Math.round((lvl + delta) * 10) / 10, -144, 10));
        touch(`s:${id}:lvl`);
        strips.get(id)?.refresh();
      }
    },
    toPos: (v) => (v - OFF_MIN) / (OFF_MAX - OFF_MIN),
    fromPos: (p) => Math.round((OFF_MIN + p * (OFF_MAX - OFF_MIN)) * 10) / 10,
    display: (v) => (v > 0 ? '+' : '') + v.toFixed(1),
    ticks: false,
  });
  fader.el.addEventListener('fstart', () => { snap = { offset: g.offset || 0, lvls: members().map((id) => [id, S.sends[id].lvl]) }; });
  fader.el.addEventListener('fend', () => {
    for (const [id] of snap?.lvls || []) release(`s:${id}:lvl`);
    snap = null;
    LS.set('groups', S.groups);
  });
  const allOn = () => members().every((id) => S.sends[id].on);
  const onBtn = h('button', { class: 'onbtn', onclick: () => {
    const v = !allOn();
    for (const id of members()) setSend(id, 'on', v);
    renderStripsOnly();
  } });
  const el = h('div', { class: 'strip grp-master' },
    h('div', { class: 'head', style: `--c:${'var(--me)'}` }, h('div', { class: 'num' }, 'GRUPO'), h('div', { class: 'nm' }, g.name),
      h('button', { class: 'star', 'aria-label': 'Editar grupo', onclick: () => editGroup(g) }, '✎')),
    h('div', { class: 'badges' }, h('span', { class: 'badge hot' }, `${members().length} CH`)),
    fader.el, fader.readout, onBtn);
  const refresh = () => { fader.render(); onBtn.textContent = allOn() ? 'ON' : 'MUTE'; onBtn.classList.toggle('muted', !allOn()); };
  refresh();
  return { el, refresh };
}

function visibleIds() {
  const all = [...S.sources.values()].filter((s) => S.sends[s.id]);
  const active = (s) => S.sends[s.id].on && S.sends[s.id].lvl > -144;
  const t = S.tab;
  if (t === 'all') return all.map((s) => s.id);
  if (t === 'active') return all.filter(active).map((s) => s.id);
  if (t === 'voc') return all.filter((s) => s.kind === 'ch' && isVoice(s.name)).map((s) => s.id);
  if (t === 'inst') return all.filter((s) => s.kind === 'ch' && !isVoice(s.name)).map((s) => s.id);
  if (t === 'fx') return all.filter((s) => s.kind === 'aux').map((s) => s.id);
  const g = S.groups.find((x) => x.id === t);
  return g ? g.members.filter((id) => S.sends[id]) : [];
}

function renderTabs() {
  const tabs = [['active', 'Ativos'], ['all', 'Todos'], ['voc', 'Vozes'], ['inst', 'Instrumentos'], ['fx', 'Aux/FX']];
  const nav = $('#tabs');
  nav.replaceChildren(
    ...tabs.map(([id, label]) => h('button', { class: 'tab' + (S.tab === id ? ' sel' : ''), onclick: () => setTab(id) }, label)),
    ...S.groups.map((g) => h('button', { class: 'tab grp' + (S.tab === g.id ? ' sel' : ''), onclick: () => setTab(g.id) }, g.name)),
    h('button', { class: 'tab', onclick: () => editGroup(null) }, '+ Grupo'),
  );
}
function setTab(t) { S.tab = t; LS.set('tab', t); renderTabs(); renderStripsOnly(); $('#strips').scrollLeft = 0; }

function renderStripsOnly() {
  const box = $('#strips');
  strips.clear();
  groupStrips = [];
  const kids = [];
  // "ME": até 2 canais fixos à esquerda, sempre visíveis.
  const me = S.me.filter((id) => S.sends[id]);
  me.forEach((id, i) => {
    const s = makeStrip(id, { me: true });
    s.el.style.left = `calc(${i} * (var(--strip-w) + 4px))`;
    strips.set(id, s);
    kids.push(s.el);
  });
  const g = S.groups.find((x) => x.id === S.tab);
  if (g) { const gs = makeGroupStrip(g); groupStrips.push(gs); kids.push(gs.el); }
  for (const id of visibleIds()) {
    if (me.includes(id)) continue;
    const s = makeStrip(id);
    strips.set(id, s);
    kids.push(s.el);
  }
  if (kids.length === me.length) kids.push(h('div', { class: 'empty' }, S.tab === 'active' ? 'Nenhum canal ativo neste retorno.\nVeja a aba "Todos".' : 'Nada aqui.'));
  box.replaceChildren(...kids);
}

function toggleMe(id) {
  const i = S.me.indexOf(id);
  if (i >= 0) S.me.splice(i, 1);
  else { S.me.push(id); if (S.me.length > 2) S.me.shift(); }
  LS.set('me', S.me);
  renderStripsOnly();
}

// ---------------------------------------------------------------- master strip
let masterFader = null;
const meter = { l: -120, r: -120, pl: -120, pr: -120, clipUntil: 0, els: null, last: 0 };
function renderMaster() {
  const m = S.master; if (!m) return;
  const box = $('#master');
  const stereo = !m.mono;
  const mk = () => { const lv = h('div', { class: 'lv' }), pk = h('div', { class: 'pk' }); return { el: h('div', { class: 'meter' }, lv, pk), lv, pk }; };
  const L = mk(), R = mk();
  const clip = h('div', { class: 'clip-led' }, 'CLIP');
  meter.els = { L, R, clip };
  masterFader = makeFader({ get: () => S.master.lvl, set: (v) => setMaster('lvl', v), key: () => 'm:lvl' });
  const mute = h('button', { class: 'onbtn' + (m.mute ? ' muted' : ''), onclick: () => { setMaster('mute', !S.master.mute); renderMaster(); } }, m.mute ? 'MUTE' : 'ON');
  box.replaceChildren(
    h('div', { class: 'title', onclick: pickBusColor, title: 'Trocar a cor do auxiliar' }, h('div', { class: 'num' }, `B${m.idx} · MEU FONE 🎨`), h('div', { class: 'nm' }, m.name)),
    h('div', { class: 'badges' },
      h('span', { class: 'badge' + (stereo ? ' pre' : '') }, stereo ? 'STEREO' : 'MONO'),
      h('span', { class: 'badge' + (m.comp ? ' hot' : '') }, 'COMP')),
    h('div', { class: 'badges' }, h('span', { class: 'badge' }, `TRIM ${m.trim > 0 ? '+' : ''}${Number(m.trim).toFixed(1)}`)),
    clip,
    h('div', { class: 'mid' }, h('div', {}, h('div', { class: 'meters', style: 'height:100%' }, L.el, R.el)), masterFader.el),
    h('div', { class: 'meter-lbl' }, h('span', {}, 'L'), h('span', {}, 'R')),
    masterFader.readout,
    mute);
  masterFader.render();
  applyBusColor();
}
const meterPct = (db) => clamp((db + 60) / 60, 0, 1) * 100;
function meterIn(l, r, ch) {
  meter.l = l; meter.r = r; meter.last = performance.now();
  if (ch) { S.chMeter = ch; S.chMeterAt = meter.last; }
  if (l > -0.5 || r > -0.5) meter.clipUntil = performance.now() + 1500;
}
function meterLoop() {
  const now = performance.now();
  const e = meter.els;
  if (e && S.view === 'mixer') {
    const stale = now - meter.last > 1000;
    const l = stale ? -120 : meter.l, r = stale ? -120 : meter.r;
    meter.pl = Math.max(l, meter.pl - 0.35); meter.pr = Math.max(r, meter.pr - 0.35);
    e.L.lv.style.height = `${meterPct(l)}%`; e.R.lv.style.height = `${meterPct(r)}%`;
    e.L.pk.style.bottom = `${meterPct(meter.pl)}%`; e.R.pk.style.bottom = `${meterPct(meter.pr)}%`;
    const clip = now < meter.clipUntil;
    e.clip.classList.toggle('on', clip); e.L.el.classList.toggle('clip', clip && meter.l > -0.5); e.R.el.classList.toggle('clip', clip && meter.r > -0.5);
    // medidor de cada fader: sobe na hora, desce devagar
    const chStale = now - S.chMeterAt > 1000;
    for (const [id, st] of strips) {
      if (!st.meterLv) continue;
      const v = chStale ? -120 : (S.chMeter[id] ?? -120);
      st.meterDb = Math.max(v, (st.meterDb ?? -120) - 0.6);
      st.meterLv.style.height = `${meterPct(st.meterDb)}%`;
      st.meterLv.classList.toggle('hot', st.meterDb > -3);
    }
  }
  requestAnimationFrame(meterLoop);
}

function renderMixer() {
  if (!S.master) return;
  renderBusChip();
  renderTabs();
  renderStripsOnly();
  renderMaster();
  renderLock();
}

// ---------------------------------------------------------------- topo / status
function linkInfo() {
  if (S.mock) return [S.link === 'online' ? 'mock' : 'connecting', 'Simulador'];
  return {
    online: ['online', 'Online'], connecting: ['connecting', 'Conectando'], reconnecting: ['reconnecting', 'Reconectando'],
    idle: ['offline', 'Sem console'], stopped: ['offline', 'Parado'],
  }[S.link] || ['offline', S.link];
}
function renderStatus() {
  const [cls, txt] = linkInfo();
  $('#link').className = 'link ' + cls;
  $('#linkText').textContent = txt;
  const banner = $('#banner');
  if (S.link === 'reconnecting' || (S.link === 'connecting' && S.view === 'mixer')) { banner.hidden = false; banner.className = 'banner'; banner.textContent = 'WING sem resposta — reconectando…'; }
  else banner.hidden = true;
  renderConnect();
}
function renderBusChip() {
  const chip = $('#busChip');
  const b = S.master;
  chip.replaceChildren(h('span', { class: 'sw', style: `--c:${b ? busColor(b.idx) : color(0)}` }), b ? `B${b.idx} ${b.name}` : 'Escolher bus');
  chip.classList.toggle('locked', !!S.lock.bus);
}
function renderLock() {
  const btn = $('#lockBtn');
  btn.textContent = S.lock.bus ? '🔒' : '🔓';
  btn.classList.toggle('locked', !!S.lock.bus);
  renderBusChip();
}

// ---------------------------------------------------------------- tela de conexão
let ipPrefilled = false;
function renderConnect() {
  const [, txt] = linkInfo();
  const c = S.console;
  $('#statusCard').replaceChildren(
    h('div', { class: 'big' }, `● ${txt}`),
    h('div', { class: 'kv' }, 'Console', h('b', {}, c ? `${c.name} (${c.model})` : S.mock ? 'Simulador' : '—')),
    h('div', { class: 'kv' }, 'IP', h('b', {}, S.mock ? 'interno' : c?.ip || S.host || '—')),
    h('div', { class: 'kv' }, 'Firmware', h('b', {}, c?.firmware || '—')),
    S.lock.bus ? h('div', { class: 'kv' }, 'Aparelho travado em', h('b', {}, `B${S.lock.bus} 🔒`)) : '',
  );
  $('#busGrid').replaceChildren(...S.buses.map((b) =>
    h('button', {
      class: 'bus-card' + (b.idx === S.bus ? ' sel' : ''), style: `--c:${busColor(b.idx)}`,
      disabled: !!S.lock.bus && S.lock.bus !== b.idx,
      onclick: () => { wakeUp(); send({ t: 'select', bus: b.idx }); },
    }, h('span', { class: 'id' }, `B${b.idx}`), h('span', { class: 'nm' }, b.name), h('span', { class: 'st' }, !b.mono ? 'ST' : 'MONO'))));
  $('#busTitle').hidden = $('#busGrid').hidden = S.link === 'idle';
  $('#noNet').hidden = S.hasNetwork !== false;
  $('#discoverBtn').disabled = $('#ipBtn').disabled = S.hasNetwork === false;
  $('#disconnectBtn').hidden = S.link === 'idle';
  $('#realMetersChk').checked = !!S.realMeters;
  // Preenche o IP da última mesa só UMA vez (não reescreve enquanto a pessoa digita).
  if (!ipPrefilled && S.host && !S.mock && !$('#ipInput').value) { $('#ipInput').value = S.host; ipPrefilled = true; }
}
function renderConsoles(list) {
  $('#consoleList').replaceChildren(...(list.length ? list : [null]).map((c) => c
    ? h('li', {}, h('span', {}, `${c.name} · ${c.model} · ${c.ip} · fw ${c.firmware}`), h('button', { class: 'btn primary', onclick: () => connectConsole(c.ip) }, 'Usar'))
    : h('li', {}, h('span', {}, platform() === 'ios'
      ? 'No iPhone/iPad a busca automática pode ser bloqueada pelo sistema. Digite o IP da WING (Setup → Network na mesa).'
      : 'Nenhuma WING respondeu. Confira se está no Wi-Fi do roteador da mesa ou use o IP manual.'))));
}
/** Aceita "192,168,1,62", espaços e ponto final extra (teclados em português). */
function cleanIp(v) { return String(v || '').trim().replace(/[,;\s]+/g, '.').replace(/\.+/g, '.').replace(/^\.|\.$/g, ''); }
function connectConsole(ip) {
  ip = cleanIp(ip);
  $('#ipInput').value = ip;
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) { toast(`IP incompleto: "${ip}". Use 4 números, ex.: 192.168.1.62`); return; }
  send({ t: 'connect', ip }); toast(`Conectando em ${ip}…`);
}

function showView(v) {
  S.view = v;
  $('#connect').hidden = v !== 'connect';
  $('#mixer').hidden = v !== 'mixer';
  $('#fineBtn').hidden = $('#presetBtn').hidden = $('#lockBtn').hidden = v !== 'mixer';
  renderStatus();
}

// ---------------------------------------------------------------- modais
function modal(build) {
  const wrap = $('#modal'), box = $('#modalBox');
  return new Promise((resolve) => {
    const close = (v) => { wrap.hidden = true; box.replaceChildren(); resolve(v); };
    box.replaceChildren(...build(close));
    wrap.hidden = false;
    wrap.onclick = (e) => { if (e.target === wrap) close(null); };
  });
}
function askPin(title, hint) {
  let pin = '';
  return modal((close) => {
    const dots = h('div', { class: 'pin-dots' }, [0, 1, 2, 3].map(() => h('i')));
    const upd = () => [...dots.children].forEach((d, i) => d.classList.toggle('f', i < pin.length));
    const press = (k) => {
      if (k === '⌫') pin = pin.slice(0, -1);
      else if (pin.length < 4) pin += k;
      upd();
      if (pin.length === 4) setTimeout(() => close(pin), 120);
    };
    return [h('h3', {}, title), h('p', {}, hint), dots,
      h('div', { class: 'keypad' }, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'].map((k) =>
        k ? h('button', { onclick: () => press(k) }, k) : h('span'))),
      h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => close(null) }, 'Cancelar'))];
  });
}
function confirmBox(title, text, ok = 'OK', danger = false) {
  return modal((close) => [h('h3', {}, title), h('p', {}, text),
    h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => close(false) }, 'Cancelar'),
      h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => close(true) }, ok))]);
}
let toastT = 0;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 2600);
}

// ---------------------------------------------------------------- PRE/POST do envio
async function toggleSendMode(id) {
  const st = S.sends[id]; if (!st || !S.master) return;
  const cur = String(st.mode || 'POST').toUpperCase().startsWith('PRE') ? 'PRE' : 'POST';
  const next = cur === 'PRE' ? 'POST' : 'PRE';
  const name = S.sources.get(id)?.name || id;
  const ok = await confirmBox(`${name} → B${S.master.idx}: mudar para ${next}?`,
    next === 'PRE'
      ? 'PRE: o seu retorno fica independente do fader do PA (o técnico pode baixar o canal no PA sem mudar o seu fone). Só este envio é alterado.'
      : 'POST: o seu retorno passa a acompanhar o fader do PA. Só este envio é alterado.',
    `Mudar para ${next}`);
  if (!ok) return;
  st.mode = next;
  send({ t: 'send', bus: S.bus, src: id, field: 'mode', v: next });
  strips.get(id)?.refresh();
}

// ---------------------------------------------------------------- cores (só neste aparelho)
function applyBusColor() {
  if (!S.master) return;
  const c = busColor(S.master.idx);
  $('#master').style.setProperty('--c', c);
  $('#master').style.setProperty('--fc', c);
  const sw = $('#busChip .sw');
  if (sw) sw.style.setProperty('--c', c);
}
function colorModal(title, hint, current, extra = []) {
  return modal((close) => [
    h('h3', {}, title), h('p', {}, hint),
    h('div', { class: 'swatches' },
      ...PALETTE.map((c) => h('button', { class: 'swatch' + (current === c ? ' sel' : ''), style: `--sw:${c}`, 'aria-label': c, onclick: () => close(c) }))),
    h('div', { class: 'actions' },
      ...extra.map(([label, val]) => h('button', { class: 'btn' + (current === val ? ' primary' : ''), onclick: () => close(val) }, label)),
      h('button', { class: 'btn', onclick: () => close('') }, 'Cor da mesa'),
      h('button', { class: 'btn', onclick: () => close(null) }, 'Cancelar')),
  ]);
}
async function pickFaderColor(id) {
  const src = S.sources.get(id);
  const c = await colorModal(`Cor do fader · ${src?.name || id}`, 'Muda só a cor neste aparelho. A mesa e os outros músicos não são afetados.', S.faderColors[id]);
  if (c === null) return;
  if (c) S.faderColors[id] = c; else delete S.faderColors[id];
  LS.set('faderColors', S.faderColors);
  strips.get(id)?.refresh();
}
async function pickBusColor() {
  if (!S.master) return;
  const idx = S.master.idx;
  const c = await colorModal(`Cor do auxiliar · B${idx} ${S.master.name}`,
    'Escolha uma cor fixa, ou "Acompanhar o fader" para o auxiliar ganhar a cor do último fader que você tocar.',
    S.busColors[idx], [['Acompanhar o fader', FOLLOW]]);
  if (c === null) return;
  if (c) S.busColors[idx] = c; else delete S.busColors[idx];
  LS.set('busColors', S.busColors);
  applyBusColor();
  renderConnect();
}

// ---------------------------------------------------------------- trava por PIN
async function onLockBtn() {
  if (S.lock.bus) {
    const pin = await askPin('Destravar aparelho', `Travado no B${S.lock.bus}. Digite o PIN.`);
    if (pin) send({ t: 'unlock', pin });
  } else {
    const pin = await askPin(`Travar no B${S.bus}`, 'Escolha um PIN de 4 dígitos. Sem ele ninguém troca o bus deste aparelho.');
    if (!pin) return;
    const again = await askPin('Confirme o PIN', 'Digite de novo.');
    if (again !== pin) { toast('PINs diferentes'); return; }
    send({ t: 'lock', pin });
    toast(`Aparelho travado no B${S.bus}`);
  }
}

// ---------------------------------------------------------------- grupos (MCA / More Me)
async function editGroup(g) {
  const isNew = !g;
  const draft = g ? { ...g, members: [...g.members] } : { id: 'g' + Date.now().toString(36), name: '', members: [], offset: 0 };
  const res = await modal((close) => {
    const name = h('input', { type: 'text', placeholder: 'Nome (ex.: BATERIA, VOZES)', value: draft.name, maxlength: 14 });
    const checks = [...S.sources.values()].filter((s) => S.sends[s.id]).map((s) => {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = draft.members.includes(s.id);
      cb.onchange = () => { draft.members = cb.checked ? [...draft.members, s.id] : draft.members.filter((x) => x !== s.id); };
      return h('label', { class: 'check' }, cb, h('span', { class: 'sw', style: `--c:${color(s.color)}` }), s.name);
    });
    return [h('h3', {}, isNew ? 'Novo grupo' : 'Editar grupo'),
      h('p', {}, 'O fader do grupo sobe/desce todos os canais juntos, mantendo a mistura entre eles. Fica salvo só neste aparelho.'),
      name, h('div', { class: 'checks' }, checks),
      h('div', { class: 'actions' },
        !isNew ? h('button', { class: 'btn danger', onclick: () => close('delete') }, 'Excluir') : null,
        h('button', { class: 'btn', onclick: () => close(null) }, 'Cancelar'),
        h('button', { class: 'btn primary', onclick: () => { draft.name = name.value.trim().toUpperCase() || 'GRUPO'; close('save'); } }, 'Salvar'))];
  });
  if (res === 'delete') { S.groups = S.groups.filter((x) => x.id !== g.id); if (S.tab === g.id) S.tab = 'active'; }
  else if (res === 'save') {
    if (!draft.members.length) { toast('Escolha ao menos um canal'); return; }
    if (isNew) S.groups.push(draft); else Object.assign(g, draft);
    S.tab = draft.id;
  } else return;
  LS.set('groups', S.groups); LS.set('tab', S.tab);
  renderTabs(); renderStripsOnly();
}

// ---------------------------------------------------------------- cenas (presets locais)
const presetKey = () => `presets.B${S.bus}`;
async function openPresets() {
  const list = LS.get(presetKey(), []);
  const act = await modal((close) => {
    const name = h('input', { type: 'text', placeholder: 'Nome da cena (ex.: Ensaio, Culto Domingo)', maxlength: 24 });
    return [h('h3', {}, `Cenas do B${S.bus}`),
      h('p', {}, 'Salvas só neste aparelho. Carregar uma cena reaplica os seus envios e o master do fone.'),
      h('div', { class: 'list' }, list.length ? list.map((p, i) => h('div', { class: 'item' },
        h('span', {}, p.name, h('small', {}, new Date(p.ts).toLocaleString('pt-BR'))),
        h('button', { class: 'btn primary', onclick: () => close({ load: i }) }, 'Carregar'),
        h('button', { class: 'btn', onclick: () => close({ del: i }) }, '✕'))) : h('p', {}, 'Nenhuma cena salva ainda.')),
      h('div', { class: 'row', style: 'display:flex;gap:8px' }, name,
        h('button', { class: 'btn', onclick: () => close({ save: name.value.trim() }) }, 'Salvar')),
      h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: () => close(null) }, 'Fechar'))];
  });
  if (!act) return;
  if ('save' in act) {
    const nm = act.save || `Cena ${list.length + 1}`;
    const snap = { name: nm, ts: Date.now(), master: { lvl: S.master.lvl, mute: S.master.mute },
      sends: Object.fromEntries(Object.entries(S.sends).map(([id, s]) => [id, { lvl: s.lvl, on: s.on, pan: s.pan }])) };
    const i = list.findIndex((p) => p.name === nm);
    if (i >= 0) list[i] = snap; else list.push(snap);
    LS.set(presetKey(), list); toast(`Cena "${nm}" salva`);
  } else if ('del' in act) {
    if (await confirmBox('Excluir cena', `Excluir "${list[act.del].name}"?`, 'Excluir', true)) { list.splice(act.del, 1); LS.set(presetKey(), list); }
  } else if ('load' in act) {
    const p = list[act.load];
    if (!(await confirmBox('Carregar cena', `Aplicar "${p.name}" ao seu retorno agora?`, 'Carregar'))) return;
    let n = 0;
    for (const [id, v] of Object.entries(p.sends)) {
      const cur = S.sends[id]; if (!cur) continue;
      for (const f of ['lvl', 'on', 'pan']) if (cur[f] !== v[f]) { cur[f] = v[f]; send({ t: 'send', bus: S.bus, src: id, field: f, v: v[f] }); n++; }
    }
    if (S.master.lvl !== p.master.lvl) { S.master.lvl = p.master.lvl; send({ t: 'master', bus: S.bus, field: 'lvl', v: p.master.lvl }); n++; }
    renderMixer(); toast(`"${p.name}" carregada (${n} ajustes)`);
  }
}

// ---------------------------------------------------------------- tela sempre acesa
async function wakeUp() {
  await keepAwake(true);
  const ind = $('#wake');
  ind.classList.toggle('on', isAwake());
  ind.title = isAwake() ? 'Tela sempre acesa' : 'Tela pode apagar neste navegador';
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wakeUp(); });
document.addEventListener('pointerdown', wakeUp, { passive: true });

// ---------------------------------------------------------------- eventos fixos
$('#busChip').onclick = () => {
  if (S.lock.bus) { toast(`Travado no B${S.lock.bus} — use o cadeado`); return; }
  showView(S.view === 'connect' && S.master ? 'mixer' : 'connect');
};
$('#fineBtn').onclick = () => {
  S.fine = !S.fine;
  $('#fineBtn').setAttribute('aria-pressed', String(S.fine));
  document.body.classList.toggle('fine', S.fine);
  toast(S.fine ? 'Ajuste fino: movimentos 5× mais precisos' : 'Ajuste normal');
};
$('#presetBtn').onclick = openPresets;
// Páginas de canais: pula uma tela inteira para o lado.
function pageStrips(dir) {
  const box = $('#strips');
  const stripW = box.querySelector('.strip')?.offsetWidth || 74;
  box.scrollBy({ left: dir * Math.max(stripW, box.clientWidth - stripW * 1.5), behavior: 'smooth' });
}
$('#pgL').onclick = () => pageStrips(-1);
setupStripScroll($('#strips'));
$('#pgR').onclick = () => pageStrips(1);
$('#lockBtn').onclick = onLockBtn;
$('#discoverBtn').onclick = () => { send({ t: 'discover' }); $('#consoleList').replaceChildren(h('li', {}, h('span', {}, 'Procurando…'))); };
$('#ipBtn').onclick = () => connectConsole($('#ipInput').value.trim());
$('#simBtn').onclick = () => { send({ t: 'connect', sim: true }); };
$('#realMetersChk').onchange = (e) => {
  send({ t: 'realMeters', on: e.target.checked });
  toast(e.target.checked ? 'Medidores reais ligados (beta). Se a conexão falhar, desligue aqui.' : 'Medidores reais desligados.');
};
$('#diagBtn').onclick = () => {
  const ip = cleanIp($('#ipInput').value);
  $('#ipInput').value = ip;
  toast(ip ? `Testando ${ip}… (3 s)` : 'Testando a rede… (3 s) — dica: digite o IP da mesa antes');
  send({ t: 'diag', ip });
};
function showDiag(r) {
  const nets = r.phoneNets.map((b) => b.replace(/\.255$/, '.x'));
  let verdict;
  if (r.transport !== 'ok') verdict = 'Este aparelho está sem acesso nativo à rede (rodando no navegador?). Use o app instalado.';
  else if (r.error) verdict = `Erro ao abrir a rede do aparelho: ${r.error}`;
  else if (r.osc.length) verdict = '✅ A mesa RESPONDEU pelo OSC. A rede está ok. Mande um print desta tela para ajustar o app se ainda não sincronizar.';
  else if (r.discovery.length) verdict = '⚠️ A mesa respondeu na descoberta (porta 2222), mas NÃO no OSC (2223). Mande um print desta tela.';
  else verdict = '❌ Nenhuma resposta da mesa. Quase sempre é rede: dados móveis ligados, rede de convidados, ou IP da mesa em outra faixa. Confira a linha "Rede do aparelho" abaixo e o IP da mesa (Setup → Network).';
  const pre = (x) => x.split('.').slice(0, 3).join('.');
  const mismatch = r.ip && nets.length && !nets.some((n) => pre(n) === pre(r.ip))
    ? `⚠️ A mesa (${r.ip}) está numa faixa diferente do aparelho (${nets.join(', ')}). Os três primeiros números precisam ser iguais.` : null;
  const line = (t) => h('div', { style: 'font:12px/1.4 ui-monospace,monospace;word-break:break-all;color:var(--dim)' }, t);
  modal((close) => [
    h('h3', {}, 'Diagnóstico de rede'),
    h('p', { style: 'color:var(--text)' }, verdict),
    mismatch ? h('p', { style: 'color:var(--me)' }, mismatch) : '',
    h('p', {}, `IP testado: ${r.ip || '(nenhum — digite o IP da mesa)'}`),
    h('p', {}, `Rede do aparelho: ${nets.join(', ') || 'desconhecida (Wi-Fi desligado?)'}`),
    r.net ? h('p', {}, `Rede usada pelo app: ${r.net.network}${r.net.wifiFound ? '' : ' (Wi-Fi não encontrado!)'}`) : '',
    h('p', {}, `Respostas — descoberta: ${r.discovery.length} · OSC: ${r.osc.length} · outras: ${r.others.length}`),
    ...r.discovery.map(line), ...r.osc.slice(0, 6).map(line), ...r.others.slice(0, 3).map(line),
    r.meters ? h('p', {}, `Medidores: ${r.meters.state} · porta ${r.meters.port}${r.meters.error ? ` · erro: ${r.meters.error}` : ''}`) : '',
    h('details', {}, h('summary', {}, 'Enviado'), ...r.sent.map(line), line(`Total enviados: ${r.stats?.tx ?? 0} · recebidos: ${r.stats?.rx ?? 0} · último de: ${r.stats?.lastFrom ?? '—'}`)),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', onclick: () => close() }, 'Fechar')),
  ]);
}
$('#disconnectBtn').onclick = async () => {
  if (await confirmBox('Desconectar', 'Desconectar deste aparelho da console?', 'Desconectar', true)) send({ t: 'disconnect' });
};
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('gesturestart', (e) => e.preventDefault()); // sem zoom de pinça no iOS

document.body.dataset.platform = platform();
showView('connect');
renderLock();
engine.post({ t: 'hello', lockBus: S.lock.bus, lockHash: S.lock.hash });
if (window.__wingStartupError) toast(window.__wingStartupError);
// No navegador comum (sem acesso à rede da mesa) abre direto no simulador, como demonstração.
if (platform() === 'browser' && !LS.get('lastConsole', null)) send({ t: 'connect', sim: true });
wakeUp();
requestAnimationFrame(meterLoop);
