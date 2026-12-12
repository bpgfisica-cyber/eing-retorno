// Codec OSC 1.0 para navegador/app (Uint8Array + DataView, sem Buffer).
const enc = new TextEncoder();
const dec = new TextDecoder();
const pad4 = (n) => (n + 3) & ~3;

function str(s) {
  const raw = enc.encode(s);
  const out = new Uint8Array(pad4(raw.length + 1));
  out.set(raw);
  return out;
}

/** args: [{type:'i'|'f'|'s', value}] */
export function encodeMessage(address, args = []) {
  const parts = [str(address), str(',' + args.map((a) => a.type).join(''))];
  for (const a of args) {
    if (a.type === 'i' || a.type === 'f') {
      const b = new Uint8Array(4);
      const dv = new DataView(b.buffer);
      if (a.type === 'i') dv.setInt32(0, Math.round(a.value)); else dv.setFloat32(0, a.value);
      parts.push(b);
    } else if (a.type === 's') parts.push(str(a.value));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function readStr(u8, off) {
  let end = off;
  while (end < u8.length && u8[end] !== 0) end++;
  if (end >= u8.length) throw new Error('OSC: string sem terminador');
  return [dec.decode(u8.subarray(off, end)), pad4(end + 1)];
}

function decodeOne(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let [address, off] = readStr(u8, 0);
  if (off >= u8.length) return { address, args: [] };
  let tags;
  [tags, off] = readStr(u8, off);
  const args = [];
  for (const t of tags.slice(1)) {
    if (t === 'i') { args.push({ type: 'i', value: dv.getInt32(off) }); off += 4; }
    else if (t === 'f') { args.push({ type: 'f', value: dv.getFloat32(off) }); off += 4; }
    else if (t === 's' || t === 'S') { const [s, n] = readStr(u8, off); args.push({ type: 's', value: s }); off = n; }
    else if (t === 'b') { const len = dv.getInt32(off); off += 4 + pad4(len); }
    else if (t === 'T') args.push({ type: 'i', value: 1 });
    else if (t === 'F') args.push({ type: 'i', value: 0 });
    else if (t === 'h' || t === 'd' || t === 't') off += 8;
    else if (t === 'N') { /* nada */ }
    else throw new Error(`OSC: tipo '${t}'`);
  }
  return { address, args };
}

/** Pacote (mensagem ou bundle) → lista de mensagens. */
export function decodePacket(u8) {
  if (u8.length >= 8 && dec.decode(u8.subarray(0, 7)) === '#bundle') {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const out = [];
    let off = 16;
    while (off + 4 <= u8.length) {
      const size = dv.getInt32(off);
      off += 4;
      out.push(...decodePacket(u8.subarray(off, off + size)));
      off += size;
    }
    return out;
  }
  return [decodeOne(u8)];
}

export const argString = (args) => args.find((a) => a.type === 's')?.value;

/** A WING responde consultas com ",sff" (texto, normalizado, real): usa o ÚLTIMO número. */
export function argNumber(args) {
  for (let i = args.length - 1; i >= 0; i--) if (args[i].type !== 's') return args[i].value;
  const s = argString(args)?.trim();
  if (s === undefined) return undefined;
  if (/^-?oo$|^-inf/i.test(s)) return -144;
  if (/^(on|true)$/i.test(s)) return 1;
  if (/^(off|false)$/i.test(s)) return 0;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : undefined;
}

export const textBytes = (s) => enc.encode(s);
export const bytesText = (u8) => dec.decode(u8);
