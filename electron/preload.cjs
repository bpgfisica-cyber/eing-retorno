const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wingUdp', {
  bind: () => ipcRenderer.invoke('udp:bind'),
  send: (bytes, address, port) => ipcRenderer.send('udp:send', bytes, address, port),
  setBroadcast: (on) => ipcRenderer.invoke('udp:setBroadcast', on),
  broadcastAddresses: () => ipcRenderer.invoke('udp:bcast'),
  close: () => ipcRenderer.invoke('udp:close'),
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
