// Runs inside the POS page (billing.gripstyle.in). Delivers Paytm payment events straight
// from the hidden Paytm page, in two ways so the POS can use whichever is easier:
//   1) window 'message' events:  { source: 'paytm-bridge', type: 'payment' | 'result', payment: {...} }
//   2) window.paytmBridge.onEvent(cb) / window.paytmBridge.recent()
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();

ipcRenderer.on('bridge', (_e, msg) => {
  window.postMessage({ source: 'paytm-bridge', ...msg }, '*');
  listeners.forEach(cb => { try { cb(msg); } catch { /* a bad listener must not break the others */ } });
});

contextBridge.exposeInMainWorld('paytmBridge', {
  isDesktopApp: true,
  onEvent(cb) {
    if (typeof cb !== 'function') return () => {};
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
  // The POS calls setFast(true) while a UPI QR is waiting, and setFast(false) when it ends.
  setFast: (on) => ipcRenderer.send('bridge:fast', !!on),
  recent: () => ipcRenderer.invoke('bridge:recent')
});
