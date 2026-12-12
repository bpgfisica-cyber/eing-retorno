// Escolhe o transporte conforme onde o app está rodando.
import { capacitorTransport } from './capacitor.js';
import { electronTransport } from './electron.js';
import { memoryTransport } from './memory.js';

export function platform() {
  if (window.wingUdp) return 'desktop';
  if (window.Capacitor?.isNativePlatform?.()) return window.Capacitor.getPlatform(); // 'android' | 'ios'
  return 'browser';
}

/** Transporte de rede real, ou null no navegador comum (que não acessa UDP). */
export function realTransport() {
  const p = platform();
  if (p === 'desktop') return electronTransport();
  if (p === 'android' || p === 'ios') return capacitorTransport();
  return null;
}

export const simTransport = () => memoryTransport({ chaos: false });

let wakeLock = null;
/** Mantém a tela acesa: nativo no app instalado, Wake Lock API no navegador. */
export async function keepAwake(on = true) {
  const p = platform();
  try {
    if (p === 'desktop') return void (await window.wingNative.keepAwake(on));
    if (p === 'android' || p === 'ios') return void (await nativeUdp().keepAwake({ enabled: on }));
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* sem suporte ou sem gesto do usuário */ }
  return undefined;
}
export const isAwake = () => platform() !== 'browser' || !!wakeLock;

let udp = null;
export function nativeUdp() {
  if (!udp) udp = window.Capacitor.registerPlugin('WingUdp');
  return udp;
}
