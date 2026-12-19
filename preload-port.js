const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('ports', {
  list: () => ipcRenderer.invoke('port:list'),
  onList: cb => ipcRenderer.on('ports', (_e, p) => cb(p)),
  choose: id => ipcRenderer.send('port:choose', id)
});
