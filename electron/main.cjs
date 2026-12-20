// App de computador (Windows/macOS/Linux). O socket UDP roda aqui, no processo principal,
// e é exposto à interface pelo preload (window.wingUdp). Sem servidor, sem nuvem.
const { app, BrowserWindow, ipcMain, protocol, net, powerSaveBlocker } = require('electron');
const dgram = require('node:dgram');
const tcpNet = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const WWW = path.join(__dirname, '..', 'www');
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

let win = null;
let sock = null;
let blocker = null;
let tcp = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 420, minHeight: 360,
    backgroundColor: '#08090b', autoHideMenuBar: true, title: 'WING Retorno',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.loadURL('app://local/index.html');
}

function broadcastAddresses() {
  try {
    return Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address.split('.').map((o, k) => Number(o) | (~Number(i.netmask.split('.')[k]) & 255)).join('.'));
  } catch { return []; }
}

ipcMain.handle('udp:bind', (_e, port) => new Promise((resolve, reject) => {
  if (sock) return resolve(sock.address().port);
  const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  s.on('message', (msg, r) => win?.webContents.send('udp:packet', msg, r.address, r.port));
  s.on('error', (e) => { if (!sock) reject(e); });
  s.bind(Number(port) || 0, () => { sock = s; resolve(s.address().port); });
}));
// TCP (protocolo nativo da WING, porta 2222) — usado para pedir os medidores
ipcMain.handle('tcp:connect', (_e, host, port) => new Promise((resolve, reject) => {
  tcp?.destroy();
  const c = tcpNet.connect({ host, port });
  c.setNoDelay(true);
  c.once('connect', () => { tcp = c; resolve(); });
  c.once('error', (e) => { if (tcp !== c) reject(e); });
  c.on('data', () => {});
  c.on('close', () => { if (tcp === c) { tcp = null; win?.webContents.send('tcp:closed'); } });
}));
ipcMain.on('tcp:send', (_e, bytes) => { tcp?.write(Buffer.from(bytes)); });
ipcMain.handle('tcp:close', () => { const c = tcp; tcp = null; c?.destroy(); });
ipcMain.on('udp:send', (_e, bytes, address, port) => { sock?.send(Buffer.from(bytes), port, address); });
ipcMain.handle('udp:setBroadcast', (_e, on) => { sock?.setBroadcast(!!on); });
ipcMain.handle('udp:bcast', () => broadcastAddresses());
ipcMain.handle('udp:close', () => { sock?.close(); sock = null; });
ipcMain.handle('power:keepAwake', (_e, on) => {
  if (on && blocker === null) blocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!on && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
});

app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname);
    const file = path.normalize(path.join(WWW, rel));
    if (!file.startsWith(WWW)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { sock?.close(); if (process.platform !== 'darwin') app.quit(); });
