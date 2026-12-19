// Tiny JSON store in the app's user-data folder (survives restarts).
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const defaults = {
  enabled: true, minutes: 5, pin: '', cid: null, phone: '',
  paytmId: '', paytmPw: '', comPort: '',
  records: {}, sent: {}, info: {}, notified: {}, seen: null, log: []
};
let file, data = { ...defaults }, timer;

function load() {
  file = path.join(app.getPath('userData'), 'store.json');
  try { data = { ...defaults, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch { data = { ...defaults }; }
}
function flush() {
  try { fs.writeFileSync(file + '.tmp', JSON.stringify(data)); fs.renameSync(file + '.tmp', file); }
  catch (e) { console.error('store write failed', e); }
}
function touch() { clearTimeout(timer); timer = setTimeout(flush, 300); }

module.exports = {
  load, flush, touch,
  all: () => data,
  get: k => data[k],
  set(o) { Object.assign(data, o); touch(); }
};
