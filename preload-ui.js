const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hub', {
  state: () => ipcRenderer.invoke('ui:getState'),
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  call: (name, ...args) => ipcRenderer.invoke('ui:' + name, ...args)
});
