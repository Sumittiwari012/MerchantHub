const { app, BrowserWindow, WebContentsView, ipcMain, Notification, session, Menu, dialog, safeStorage } = require('electron');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const DEV = process.argv.includes('--dev');
// Present a normal Chrome identity (no "Electron/x" or app-name token) to the sites.
try { app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|merchant-hub)\/\S+/gi, ''); } catch { /* keep default */ }

// Keep the covered Paytm page fully alive (no occlusion / background slowdown).
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// ── The only two sites this app runs ──
const PAYTM_URL = 'https://dashboard.paytm.com/next/transactions';
const POS_URL = 'https://billing.gripstyle.in/';
const PAYTM_HOSTS = ['paytm.com', 'paytm.in', 'paytmbank.com', 'paytmpayments.com']; // login redirects
const POS_HOSTS = ['gripstyle.in'];

const API = 'https://gripstyleapi.runasp.net/api/';
const INVOICE_PREFIX = 'GSC';           // same as the extension; change if your invoices start differently
const BAR_H = 44;
const FRESH_MS = 15 * 60 * 1000;        // older payments are never announced

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

let win, bar, pos, paytm, settingsWin, quitting = false;
let unlocked = false, needsLogin = false, paytmShown = false;
let rowCount = null, lastScan = null, lastBounce = 0, lastLoginAlert = 0, refreshTimer;
let lastAutoLoginTry = 0, autoLoginTries = 0, autoLoginBusy = false;

const hash = s => crypto.createHash('sha256').update('merchant-hub:' + s).digest('hex');
const hostOk = (url, hosts) => {
  try { const h = new URL(url).hostname; return hosts.some(s => h === s || h.endsWith('.' + s)); }
  catch { return false; }
};

// ── Saved Paytm password: encrypted with the Windows user's own key, so the
// file on disk is useless on another PC or to anyone without this Windows login. ──
function savePaytmPassword(pw) {
  if (!pw) { store.set({ paytmPw: '' }); return; }
  if (!safeStorage.isEncryptionAvailable()) return false;
  store.set({ paytmPw: safeStorage.encryptString(pw).toString('base64') });
  return true;
}
function readPaytmPassword() {
  const enc = store.get('paytmPw');
  if (!enc || !safeStorage.isEncryptionAvailable()) return '';
  try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); }
  catch { return ''; }
}

// ══════════════════════════ window + views ══════════════════════════
function mkView(partition, preload) {
  return new WebContentsView({
    webPreferences: {
      partition, preload: path.join(__dirname, preload),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false, devTools: DEV
    }
  });
}

// Keeps each site inside its own domain(s); pop-ups only for the POS (customer display).
function lock(wc, hosts, allowPopups) {
  const block = (e, url) => { if (!hostOk(url, hosts)) e.preventDefault(); };
  wc.on('will-navigate', block);
  wc.on('will-redirect', block);
  wc.setWindowOpenHandler(({ url }) => {
    if (allowPopups && (!url || url === 'about:blank' || hostOk(url, hosts))) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
    }
    if (!allowPopups && hostOk(url, hosts)) wc.loadURL(url);
    return { action: 'deny' };
  });
  if (allowPopups) {
    wc.on('did-create-window', child => {
      child.setMenuBarVisibility(false);
      lock(child.webContents, hosts, true);
    });
  }
}

function layout() {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize();
  bar.setBounds({ x: 0, y: 0, width: w, height: BAR_H });
  pos.setBounds({ x: 0, y: BAR_H, width: w, height: Math.max(h - BAR_H, 0) });
  paytm.setBounds({ x: 0, y: BAR_H, width: w, height: Math.max(h - BAR_H, 0) });
}

// ── COM port picker (same flow as a browser: you choose the port) ──
let portWin = null, portCb = null, portList = [];

function finishPick(id) { const cb = portCb; portCb = null; if (cb) cb(id || ''); }

function showPortPicker(ports, cb) {
  finishPick('');                       // cancel any earlier request
  portList = ports; portCb = cb;
  if (portWin && !portWin.isDestroyed()) { portWin.webContents.send('ports', portList); portWin.focus(); return; }
  portWin = new BrowserWindow({
    parent: win, modal: true, width: 460, height: 420, title: 'Select COM port',
    autoHideMenuBar: true, minimizable: false,
    webPreferences: { preload: path.join(__dirname, 'preload-port.js'), contextIsolation: true, sandbox: true, devTools: DEV }
  });
  portWin.setMenu(null);
  portWin.loadFile(path.join(__dirname, 'ui', 'picker.html'));
  portWin.on('closed', () => { portWin = null; finishPick(''); });
}

ipcMain.handle('port:list', e => (portWin && !portWin.isDestroyed() && e.sender === portWin.webContents ? portList : []));
ipcMain.on('port:choose', (e, id) => {
  if (!portWin || portWin.isDestroyed() || e.sender !== portWin.webContents) return;
  finishPick(id);
  portWin.close();
});

function setupSessions() {
  const posSes = session.fromPartition('persist:pos');
  const allowed = ['serial', 'window-management', 'fullscreen', 'notifications', 'clipboard-sanitized-write'];
  posSes.setPermissionRequestHandler((wc, perm, cb) => cb(allowed.includes(perm)));
  posSes.setPermissionCheckHandler((wc, perm) => allowed.includes(perm));
  // Web Serial devices are allowed; the POS page itself remembers which port to reopen.
  posSes.setDevicePermissionHandler(d => d.deviceType === 'serial');

  posSes.on('select-serial-port', (event, ports, wc, cb) => {
    event.preventDefault();
    if (DEV) console.log('select-serial-port ->', JSON.stringify(ports));
    showPortPicker(ports, cb);
  });
  // Keep the open picker up to date when the cable is plugged in or out.
  posSes.on('serial-port-added', (_e, port) => {
    if (!portCb || portList.some(p => p.portId === port.portId)) return;
    portList = [...portList, port];
    portWin && !portWin.isDestroyed() && portWin.webContents.send('ports', portList);
  });
  posSes.on('serial-port-removed', (_e, port) => {
    if (!portCb) return;
    portList = portList.filter(p => p.portId !== port.portId);
    portWin && !portWin.isDestroyed() && portWin.webContents.send('ports', portList);
  });

  session.fromPartition('persist:paytm').setPermissionRequestHandler((wc, perm, cb) => cb(false));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1366, height: 820, minWidth: 900, minHeight: 600,
    title: 'Merchant Hub', icon: path.join(__dirname, 'assets', 'icon.png'),
    backgroundColor: '#ffffff'
  });
  win.setMenu(null);

  paytm = mkView('persist:paytm', 'preload-paytm.js');
  pos = mkView('persist:pos', 'preload-pos.js');
  bar = mkView(undefined, 'preload-ui.js');
  [paytm, pos, bar].forEach(v => v.setBackgroundColor('#ffffff'));
  // Paytm sits underneath the POS: always "visible" to Chromium (so it is never throttled),
  // but nobody can see or touch it unless it is brought to the front.
  win.contentView.addChildView(paytm);
  win.contentView.addChildView(pos);
  win.contentView.addChildView(bar);
  layout();
  win.on('resize', layout);

  lock(paytm.webContents, PAYTM_HOSTS, false);
  lock(pos.webContents, POS_HOSTS, true);

  const pw = paytm.webContents;
  pw.on('did-navigate', checkLogin);
  pw.on('did-navigate-in-page', checkLogin);
  pw.on('did-finish-load', checkLogin);
  pw.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (isMain && code !== -3) setTimeout(() => { if (!pw.isDestroyed()) pw.loadURL(PAYTM_URL); }, 30000);
  });
  pw.on('render-process-gone', () => setTimeout(() => pw.loadURL(PAYTM_URL), 3000));
  pos.webContents.on('render-process-gone', () => setTimeout(() => pos.webContents.loadURL(POS_URL), 3000));

  bar.webContents.loadFile(path.join(__dirname, 'ui', 'bar.html'));
  pos.webContents.loadURL(POS_URL);
  paytm.webContents.loadURL(PAYTM_URL);
  if (DEV) {   // npm run dev: show the POS page's console (COM display errors) in a separate window and the terminal
    pos.webContents.openDevTools({ mode: 'detach' });
    pos.webContents.on('console-message', (_e, level, message) => { if (/COM display|serial/i.test(message)) console.log('[POS]', message); });
  }

  win.on('close', e => {
    if (quitting) return;
    const r = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['Keep running', 'Close app'], defaultId: 0, cancelId: 0,
      title: 'Close Merchant Hub', message: 'Closing stops Paytm payment monitoring.', detail: 'Are you sure?'
    });
    if (r === 0) e.preventDefault(); else quitting = true;
  });
  win.maximize();
  win.show();
}

function showPaytm(v) {
  paytmShown = v;
  if (v) { win.contentView.addChildView(paytm); paytm.webContents.focus(); }
  else { win.contentView.addChildView(pos); pos.webContents.focus(); }
  win.contentView.addChildView(bar);
  pushState();
}

// ══════════════════════════ login detection / refresh ══════════════════════════
function checkLogin() {
  const url = paytm.webContents.getURL();
  if (!url || url === 'about:blank') return;
  const onDash = /^https:\/\/dashboard\.paytm\.com\//.test(url);
  const loggedOut = !onDash || /login|signin/i.test(url);
  if (loggedOut) {
    if (!needsLogin) {
      needsLogin = true;
      if (Date.now() - lastLoginAlert > 30 * 60 * 1000) {
        lastLoginAlert = Date.now();
        notify('Paytm login needed', 'Payment monitoring is paused. Press "Log in to Paytm" at the top of the window.');
        win.flashFrame(true);
      }
      pushState();
    }
    tryAutoLogin();
    return;
  }
  if (needsLogin) {
    needsLogin = false;
    if (paytmShown) showPaytm(false);
    lastLoginAlert = 0;
    pushState();
  }
  // After login Paytm may land on another page: bring it back to the transactions list.
  if (!/\/transactions/.test(url) && Date.now() - lastBounce > 15000) {
    lastBounce = Date.now();
    paytm.webContents.loadURL(PAYTM_URL);
  }
}

// ── Auto-login: the "Dashboard Locked" inactivity screen and the plain
// mobile/password login form only (never when Paytm itself asks for an OTP). ──
const AUTO_LOGIN_COOLDOWN_MS = 25 * 60 * 1000; // at most ~2-3 tries per hour
async function tryAutoLogin() {
  if (autoLoginBusy || !paytm || paytm.webContents.isDestroyed()) return;
  const id = store.get('paytmId');
  const pw = readPaytmPassword();
  if (!id || !pw) return; // nothing saved: leave it to the person, as before
  if (Date.now() - lastAutoLoginTry < AUTO_LOGIN_COOLDOWN_MS) return;
  lastAutoLoginTry = Date.now();
  autoLoginBusy = true;
  try {
    const wc = paytm.webContents;
    const url = wc.getURL();

    // "Dashboard Locked" - inactivity screen on the transactions page itself.
    if (/dashboard\.paytm\.com\//.test(url)) {
      const locked = await wc.executeJavaScript(
        `/dashboard locked/i.test(document.body.innerText)`
      ).catch(() => false);
      if (locked) {
        await wc.executeJavaScript(`
          (() => {
            const btn = [...document.querySelectorAll('button, a')]
              .find(b => /login again/i.test(b.textContent));
            btn?.click();
          })();
        `).catch(() => {});
        await new Promise(r => setTimeout(r, 1500));
      }
    }

    const onLogin = /dashboard\.paytm\.com\/login/.test(wc.getURL());
    if (!onLogin) return;

    const filled = await wc.executeJavaScript(`
      (() => {
        const fields = [...document.querySelectorAll('input')];
        const idField = fields.find(i => /mobile number or email/i.test(i.placeholder || ''));
        const pwField = fields.find(i => i.type === 'password' || /paytm password/i.test(i.placeholder || ''));
        if (!idField || !pwField) return false;
        const setVal = (el, v) => {
          const proto = Object.getPrototypeOf(el);
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          setter.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        setVal(idField, ${JSON.stringify(id)});
        setVal(pwField, ${JSON.stringify(pw)});
        return true;
      })();
    `).catch(() => false);
    if (!filled) return;

    await new Promise(r => setTimeout(r, 300));
    await wc.executeJavaScript(`
      (() => {
        const btn = [...document.querySelectorAll('button')]
          .find(b => /sign in securely/i.test(b.textContent));
        btn?.click();
      })();
    `).catch(() => {});

    // Give Paytm a few seconds: either it lands back on the dashboard (done,
    // checkLogin() picks that up), or it shows an OTP step, which this never
    // touches - the person is alerted as usual and can log in by hand.
    autoLoginTries += 1;
  } finally {
    setTimeout(() => { autoLoginBusy = false; }, 4000);
  }
}

function scheduleRefresh() {
  clearInterval(refreshTimer);
  const { enabled, minutes } = store.all();
  if (!enabled) return;
  refreshTimer = setInterval(() => {
    if (!needsLogin && !autoLoginBusy && !paytm.webContents.isDestroyed()) paytm.webContents.reload();
  }, Math.max(1, Number(minutes) || 5) * 60000);
}

// ══════════════════════════ notifications ══════════════════════════
function notify(title, body) {
  try {
    const n = new Notification({ title, body });
    n.on('click', () => { win.show(); win.focus(); });
    n.show();
  } catch (e) { console.error(e); }
}

// ══════════════════════════ payments pipeline (ported from the extension) ══════════════════════════
function extractInvoice(comment) {
  const text = comment || '';
  const re = new RegExp('(?:^|[^A-Za-z0-9])(' + INVOICE_PREFIX + '[A-Za-z0-9._\\/-]*)', 'i');
  const found = text.match(re)?.[1];
  if (found) return found.replace(/[._\/-]+$/, '');
  return text.trim();
}

const post = (p, body) => fetch(API + p, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
});

const amountOf = r => Number(String(r.amount || '').replace(/[^\d.]/g, ''));

function publicRec(key) {
  const s = store.all(); const r = s.records[key]; if (!r) return null;
  return {
    key, invoice: extractInvoice(r.comment), amount: amountOf(r), amountText: r.amount,
    name: r.name, time: r.time, ts: r.ts, ok: r.ok, code: r.code, comment: r.comment,
    status: s.sent[key] || (r.ok ? 'waiting' : 'not sent'), info: s.info[key] || null
  };
}
function relay(msg) {
  try { if (pos && !pos.webContents.isDestroyed()) pos.webContents.send('bridge', msg); } catch { /* ignore */ }
}

async function upload() {
  const s = store.all();
  if (!s.cid) return;
  const entries = Object.entries(s.records).sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
  for (const [key, r] of entries) {
    if (s.sent[key] || !r.code) continue;
    const note = extractInvoice(r.comment);

    if (!r.ok) {
      if (!r.at || Date.now() - r.at > FRESH_MS) { s.sent[key] = 'old'; store.touch(); continue; }
      try {
        const res = await post('Payments/AddFailedTransaction', {
          customerId: s.cid, name: r.name, invoiceNumber: note, amount: amountOf(r),
          responseCode: r.code, transactionDateTime: new Date(r.ts).toISOString()
        });
        if (res.status >= 500) return;
        s.sent[key] = res.ok ? 'declined reported' : `rejected (${res.status})`;
        store.touch(); relay({ type: 'result', payment: publicRec(key) });
      } catch (e) { console.warn('AddFailedTransaction network error, will retry', e.message); return; }
      continue;
    }

    let res;
    try {
      res = await post('Payments/AddTransaction', {
        customerId: s.cid, name: r.name, invoiceNumber: note, amount: amountOf(r),
        transactionDateTime: new Date(r.ts).toISOString()
      });
    } catch (e) { console.warn('AddTransaction network error, will retry', e.message); return; }
    if (res.status >= 500) return;
    const text = await res.text().catch(() => '');
    let body = {};
    try { body = JSON.parse(text); } catch { /* plain text error */ }
    s.sent[key] = res.ok ? body.status || 'sent' : `rejected (${res.status})`;
    s.info[key] = {
      invoice: note, amountMatches: body.amountMatches, expected: body.amount,
      message: res.ok ? '' : (body.message || text || '').toString().slice(0, 100)
    };
    store.touch();
    relay({ type: 'result', payment: publicRec(key) });
  }
}

function describe(r, status, inf = {}, loggedIn) {
  const invoice = inf.invoice || extractInvoice(r.comment) || '-';
  let head, state;
  if (!r.ok) { head = `❌ Payment declined ${r.amount}`; state = `Status: Declined / failed (response code ${r.code})`; }
  else if (!loggedIn) { head = `⚠️ Payment received ${r.amount}`; state = 'Status: Not verified (log in to the server in Settings)'; }
  else if (status === 'confirmed') {
    if (inf.amountMatches === false) { head = `⚠️ Payment accepted, amount differs ${r.amount}`; state = `Status: Verified, but the invoice amount was ₹${inf.expected}`; }
    else { head = `✅ Payment accepted ${r.amount}`; state = 'Status: Verified and matched to the invoice'; }
  } else if (status === 'recorded') { head = `⚠️ Payment received ${r.amount}`; state = 'Status: Not matched (no open QR for this invoice)'; }
  else if (status === 'duplicate') { head = `ℹ️ Duplicate payment ${r.amount}`; state = 'Status: Already recorded, ignored'; }
  else if (/^rejected/.test(status)) { head = `❌ Server rejected payment ${r.amount}`; state = `Status: ${status}${inf.message ? ' - ' + inf.message : ''}`; }
  else { head = `✅ Payment received ${r.amount}`; state = `Status: ${status}`; }
  return { title: head, message: [`Invoice: ${invoice}`, `Name: ${r.name || '-'}`, `Amount: ${r.amount}`, `Time: ${r.time}`, state].join('\n') };
}

function announceNow() {
  const s = store.all(); let changed = false;
  for (const [key, r] of Object.entries(s.records)) {
    if (s.notified[key] || !r.code) continue;
    if (!r.at || Date.now() - r.at > FRESH_MS) { s.notified[key] = 'old'; changed = true; continue; }
    const status = s.sent[key];
    if (r.ok && s.cid && !status) continue;           // wait for the server answer
    s.notified[key] = Date.now(); changed = true;
    const { title, message } = describe(r, status, s.info[key], !!s.cid);
    notify(title, message);
  }
  if (changed) store.touch();
}

let chain = Promise.resolve();
const sync = () => { chain = chain.then(upload).then(announceNow).then(pushState).catch(console.error); };

function handleRows(rows, empty) {
  rowCount = rows.length; lastScan = Date.now();
  if (!rows.length && !empty) { pushState(); return; }
  const seenArr = store.get('seen');
  const known = new Set(seenArr || []);
  const fresh = seenArr ? rows.filter(r => !known.has(r)) : [];
  const log = [...fresh.map(text => ({ text, at: Date.now() })), ...store.get('log')].slice(0, 100);
  const seen = [...new Set([...rows, ...known])].slice(0, 1000);
  store.set({ seen, log });
  pushState();
}

function prune() {
  const s = store.all(); const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  for (const [k, r] of Object.entries(s.records)) {
    if ((r.at || 0) < cutoff) { delete s.records[k]; delete s.sent[k]; delete s.info[k]; delete s.notified[k]; }
  }
}

// ══════════════════════════ IPC: Paytm page ══════════════════════════
const fromPaytm = e => paytm && e.sender === paytm.webContents;
ipcMain.handle('paytm:getRecord', (e, key) => (fromPaytm(e) ? store.get('records')[key] || null : null));
ipcMain.on('paytm:rows', (e, msg) => {
  if (!fromPaytm(e) || !msg || !Array.isArray(msg.rows)) return;
  handleRows(msg.rows.map(String), !!msg.empty);
});
// ── Fast refresh while a QR is waiting ──
// The POS turns it on when a UPI QR opens and off when it closes. It also switches
// itself off after 12 minutes, in case the POS never says stop.
let paytmBusy = false, fastUntil = 0, fastTimer = null;
const FAST_EVERY_MS = 12 * 1000;
function fastTick() {
  if (Date.now() > fastUntil) { clearInterval(fastTimer); fastTimer = null; return; }
  if (needsLogin || paytmBusy || !paytm || paytm.webContents.isDestroyed() || paytm.webContents.isLoading()) return;
  paytm.webContents.reload();
}
ipcMain.on('paytm:busy', (e, v) => { if (fromPaytm(e)) paytmBusy = !!v; });
ipcMain.on('bridge:fast', (e, on) => {
  if (!pos || e.sender !== pos.webContents) return;
  if (!on) { fastUntil = 0; return; }
  fastUntil = Date.now() + 12 * 60 * 1000;
  if (!fastTimer) { fastTimer = setInterval(fastTick, FAST_EVERY_MS); fastTick(); }
});

ipcMain.on('paytm:diag', (e, text) => {
  if (!fromPaytm(e) || typeof text !== 'string') return;
  store.set({ log: [{ text, at: Date.now() }, ...store.get('log')].slice(0, 100) });
  pushState();
});
ipcMain.on('paytm:record', (e, msg) => {
  if (!fromPaytm(e) || !msg || typeof msg.key !== 'string' || typeof msg.record !== 'object') return;
  store.get('records')[msg.key] = msg.record;
  prune(); store.touch();
  // Straight to the POS, no internet round trip.
  const p = publicRec(msg.key);
  if (p && p.code) relay({ type: 'payment', payment: p });
  sync(); pushState();
});

// ══════════════════════════ IPC: POS page ══════════════════════════
ipcMain.handle('bridge:recent', e => {
  if (e.sender !== pos.webContents) return [];
  return Object.keys(store.get('records')).map(publicRec).filter(Boolean)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 30);
});

// ══════════════════════════ IPC: top bar + settings ══════════════════════════
const authorized = () => !store.get('pin') || unlocked;
const fromSettings = e => settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents;
const fromUi = e => e.sender === bar.webContents || fromSettings(e);
const ui = (name, fn) => ipcMain.handle('ui:' + name, (e, ...a) => (fromUi(e) ? fn(e, ...a) : null));

function getState() {
  const s = store.all();
  const recent = Object.keys(s.records).map(publicRec).filter(Boolean)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 30);
  return {
    needsLogin, paytmShown, loggedIn: !!s.cid, phone: s.phone, enabled: s.enabled, minutes: s.minutes,
    hasPin: !!s.pin, unlocked: authorized(), rowCount, lastScan, recent, log: s.log.slice(0, 30)
  };
}
function pushState() {
  const st = getState();
  for (const v of [bar && bar.webContents, settingsWin && !settingsWin.isDestroyed() && settingsWin.webContents]) {
    if (v && !v.isDestroyed()) v.send('state', st);
  }
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.focus(); return; }
  unlocked = false;
  settingsWin = new BrowserWindow({
    parent: win, modal: true, width: 600, height: 760, title: 'Settings', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload-ui.js'), contextIsolation: true, sandbox: true, devTools: DEV }
  });
  settingsWin.setMenu(null);
  settingsWin.loadFile(path.join(__dirname, 'ui', 'settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; unlocked = false; pushState(); });
}

ui('getState', () => getState());
ui('openSettings', () => { openSettings(); });
ui('loginPaytm', () => { showPaytm(true); });
ui('backToPos', () => { showPaytm(false); });
ui('refreshCurrent', () => {
  // Reloads whichever page is currently showing: Paytm while logging in or
  // being viewed, the POS otherwise.
  const v = paytmShown ? paytm : pos;
  if (v && !v.webContents.isDestroyed()) v.webContents.reload();
});
ui('showPaytm', e => { if (fromSettings(e) && authorized()) { showPaytm(true); settingsWin.close(); } });
ui('reloadPaytm', e => { if (fromSettings(e) && authorized()) paytm.webContents.loadURL(PAYTM_URL); });
ui('getAutoLogin', e => {
  if (!fromSettings(e) || !authorized()) return null;
  return { paytmId: store.get('paytmId') || '', hasPassword: !!store.get('paytmPw') };
});
ui('setAutoLogin', (e, c) => {
  if (!fromSettings(e) || !authorized() || !c) return false;
  if (typeof c.paytmId === 'string') store.set({ paytmId: c.paytmId.trim() });
  if (typeof c.password === 'string' && c.password !== '') {
    if (savePaytmPassword(c.password) === false) return false;
  }
  return true;
});
ui('clearAutoLogin', e => {
  if (!fromSettings(e) || !authorized()) return false;
  store.set({ paytmId: '', paytmPw: '' });
  return true;
});
ui('unlock', (e, pin) => {
  if (!fromSettings(e)) return false;
  const p = store.get('pin');
  if (!p || hash(String(pin)) === p) { unlocked = true; pushState(); return true; }
  return false;
});
ui('setConfig', (e, c) => {
  if (!fromSettings(e) || !authorized() || !c) return false;
  const minutes = Math.min(60, Math.max(1, Number(c.minutes) || 5));
  store.set({ enabled: !!c.enabled, minutes });
  scheduleRefresh(); pushState(); return true;
});
ui('setPin', (e, pin) => {
  if (!fromSettings(e) || !authorized()) return false;
  store.set({ pin: pin ? hash(String(pin)) : '' });
  unlocked = true; pushState(); return true;
});
ui('clearLog', e => { if (fromSettings(e) && authorized()) { store.set({ log: [] }); pushState(); } });

const result = async fn => { try { return await fn(); } catch { return { ok: false, message: 'Network error. Try again.' }; } };
ui('sendOtp', (e, phone) => result(async () => {
  if (!fromSettings(e) || !authorized()) return { ok: false, message: 'Locked.' };
  phone = String(phone || '').trim();
  store.set({ phone });
  const res = await post('Payments/SendLoginOtp', { phoneNumber: phone });
  return res.ok ? { ok: true, message: 'OTP sent on WhatsApp.' } : { ok: false, message: `Request failed (${res.status}). Check the number.` };
}));
ui('verifyOtp', (e, phone, otp) => result(async () => {
  if (!fromSettings(e) || !authorized()) return { ok: false, message: 'Locked.' };
  const res = await post('Payments/VerifyLoginOtp', { phoneNumber: String(phone || '').trim(), otpVal: Number(otp) });
  if (!res.ok) return { ok: false, message: `Request failed (${res.status}). Check the OTP.` };
  store.set({ cid: (await res.json()).id });
  sync(); pushState();
  return { ok: true, message: 'Verification is on.' };
}));
ui('serverLogout', e => {
  if (!fromSettings(e) || !authorized()) return false;
  const s = store.all(); delete s.cid; store.set({ cid: null }); pushState(); return true;
});

// ══════════════════════════ start ══════════════════════════
app.whenReady().then(() => {
  store.load();
  Menu.setApplicationMenu(null);
  setupSessions();
  createWindow();
  scheduleRefresh();
  setInterval(sync, 60000);    // retry pending uploads every minute
  sync();
});
app.on('before-quit', () => { quitting = true; store.flush(); });
app.on('window-all-closed', () => app.quit());
