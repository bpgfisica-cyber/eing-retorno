const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wingUdp', {
  bind: (port) => ipcRenderer.invoke('udp:bind', port),
  send: (bytes, address, port) => ipcRenderer.send('udp:send', bytes, address, port),
  setBroadcast: (on) => ipcRenderer.invoke('udp:setBroadcast', on),
  broadcastAddresses: () => ipcRenderer.invoke('udp:bcast'),
  close: () => ipcRenderer.invoke('udp:close'),
  tcpConnect: (host, port) => ipcRenderer.invoke('tcp:connect', host, port),
  tcpSend: (bytes) => ipcRenderer.send('tcp:send', bytes),
  tcpClose: () => ipcRenderer.invoke('tcp:close'),
  onTcpClosed: (cb) => {
    const f = () => cb();
    ipcRenderer.on('tcp:closed', f);
    return () => ipcRenderer.removeListener('tcp:closed', f);
  },
  onPacket: (cb) => {
    const f = (_e, data, address, port) => cb(data, address, port);
    ipcRenderer.on('udp:packet', f);
    return () => ipcRenderer.removeListener('udp:packet', f);
  },
});
contextBridge.exposeInMainWorld('wingNative', {
  platform: 'electron',
  keepAwake: (on) => ipcRenderer.invoke('power:keepAwake', on),
});
