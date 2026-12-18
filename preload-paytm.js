// Runs inside the (hidden) Paytm page. Same reading logic as the extension's content.js,
// but results go straight to the app instead of chrome.storage.
const { ipcRenderer } = require('electron');

let timer;
let busy = false;
const tries = {};
const doneKeys = new Set();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = el => el.innerText.replace(/\s+/g, ' ').trim();

// A payment row has a time, a masked transaction ID and an amount.
const isRow = text => /\d{1,2} [A-Za-z]{3},? *\d{1,2}:\d{2} *[AP]M/i.test(text) && /\*\*\s*\d{3,}/.test(text) && text.includes('₹');

// "10 Dec, 10:30 AM" -> timestamp. Year is not on the page: use this year, or last year if that is in the future.
function parseRowTime(time) {
  const m = time.match(/(\d{1,2}) ([A-Za-z]{3}),? *(\d{1,2}:\d{2} *[AP]M)/i);
  if (!m) return NaN;
  const now = new Date();
  let ts = Date.parse(`${m[1]} ${m[2]} ${now.getFullYear()} ${m[3]}`);
  if (ts > now.getTime() + 24 * 3600 * 1000) ts = Date.parse(`${m[1]} ${m[2]} ${now.getFullYear() - 1} ${m[3]}`);
  return ts;
}

function scan() {
  if (!location.pathname.includes('/transactions')) return;
  const matches = [...document.querySelectorAll('tr, li, div')]
    .filter(el => el.textContent.includes('₹') && el.textContent.includes('**') && isRow(el.innerText));
  const outer = new Set();
  matches.forEach(el => { for (let p = el.parentElement; p; p = p.parentElement) outer.add(p); });
  const leaves = matches.filter(el => !outer.has(el));
  const rows = leaves.map(clean);
  const empty = /TOTAL TRANSACTIONS\s+0\b/i.test(document.body.innerText);
  ipcRenderer.send('paytm:rows', { rows, empty });
  collect(leaves);
}

window.addEventListener('DOMContentLoaded', () => {
  // Wait until the page stops changing before reading it.
  new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(scan, 1000); })
    .observe(document.body, { childList: true, subtree: true, characterData: true });
  timer = setTimeout(scan, 1500);
});

// The details panel is the smallest block holding both its header and its payment details.
function drawer() {
  const has = el => /download receipt/i.test(el.textContent) && /payment details/i.test(el.textContent);
  return [...document.querySelectorAll('div, aside, section')]
    .filter(el => has(el) && el.getClientRects().length).pop();
}

// A full mouse sequence works on pages that listen for mousedown/up as well as click.
const click = el => {
  if (!el) return;
  for (const t of ['mousedown', 'mouseup', 'click']) {
    el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
  }
};
const diag = text => { try { ipcRenderer.send('paytm:diag', String(text).slice(0, 300)); } catch { /* ignore */ } };

async function waitFor(check) {
  for (let i = 0; i < 80; i++) {
    const found = check();
    if (found) return found;
    await sleep(100);
  }
}
async function gone(ms) {
  for (let t = 0; t < ms; t += 100) { if (!drawer()) return true; await sleep(100); }
  return !drawer();
}
async function close() {
  click(drawer()?.querySelector('svg, img, i, [class*="back" i], [class*="close" i]'));
  if (await gone(1000)) return;
  click(document.elementFromPoint(200, innerHeight / 2)); // dimmed area
  if (await gone(1000)) return;
  location.reload(); // last resort; collection resumes after loading
}

async function collect(elements) {
  if (busy || drawer()) return;
  busy = true; ipcRenderer.send('paytm:busy', true);
  try {
    for (const el of elements) {
      if (!el.isConnected) break;
      const key = clean(el);
      const existing = await ipcRenderer.invoke('paytm:getRecord', key);
      if (existing?.ok || existing?.code) { doneKeys.add(key); continue; }
      if (tries[key] >= 5) continue;
      tries[key] = (tries[key] || 0) + 1;

      const id = key.match(/\*\*\s*(\d+)/)[1];
      // Each attempt clicks a different part of the row (last child, the row itself, the middle).
      const all = [...el.querySelectorAll('*')];
      const targets = [all[all.length - 1], el, all[Math.floor(all.length / 2)], all[0], el];
      click(targets[(tries[key] - 1) % targets.length] || el);
      const panel = await waitFor(() => {
        const d = drawer();
        return d && /response code\s*\d+/i.test(d.innerText) && new RegExp('\\*+\\d*' + id + '(?!\\d)').test(d.innerText) && d;
      });
      if (!panel) {
        const d = drawer();
        diag(`Could not read **${id} (try ${tries[key]}/5): ${d ? 'panel opened but no response code / id match' : 'details panel did not open'}`);
      }
      if (panel) {
        await sleep(250);
        const lines = panel.innerText.split(/[\n\t]+/).map(s => s.trim()).filter(Boolean);
        const after = label => {
          const i = lines.findIndex(l => l.toLowerCase() === label);
          return i < 0 ? '' : lines[i + 1] || '';
        };
        const time = key.match(/\d{1,2} [A-Za-z]{3},? *\d{1,2}:\d{2} *[AP]M/i)[0];
        const record = {
          time, ts: parseRowTime(time), at: Date.now(),
          name: after('name'),
          amount: (key.match(/₹\s*[\d,.]+/) || [''])[0],
          comment: after('comment'),
          code: after('response code'),
          ok: after('response code') === '01'   // only successful payments are verified
        };
        ipcRenderer.send('paytm:record', { key, record });
        doneKeys.add(key);
      }
      if (drawer()) await close();
    }
  } finally {
    busy = false; ipcRenderer.send('paytm:busy', false);
    // Some row is still unread: try again shortly instead of waiting for the page to change.
    if (elements.some(e => e.isConnected && tries[clean(e)] < 5 && !doneKeys.has(clean(e)))) {
      clearTimeout(timer); timer = setTimeout(scan, 4000);
    }
  }
}
