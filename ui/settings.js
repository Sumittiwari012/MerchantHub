const $ = id => document.getElementById(id);
let filled = false;

function say(id, text, ok) {
  const el = $(id);
  el.textContent = text || '';
  el.className = 'msg ' + (text ? (ok ? 'ok' : 'bad') : '');
}

function render(s) {
  const locked = s.hasPin && !s.unlocked;
  $('lock').hidden = !locked;
  $('main').hidden = locked;
  if (locked) return;

  if (!filled) {            // fill inputs once so typing is never overwritten
    filled = true;
    $('enabled').checked = s.enabled;
    $('minutes').value = s.minutes;
    $('phone').value = s.phone || '';
    hub.call('getAutoLogin').then(a => {
      if (!a) return;
      $('paytmId').value = a.paytmId || '';
      $('paytmPw').placeholder = a.hasPassword
        ? 'Paytm password (saved - leave blank to keep it)'
        : 'Paytm password';
    });
  }
  $('paytmStatus').textContent = s.needsLogin
    ? 'Paytm is logged out. Use "Log in to Paytm" in the top bar.'
    : `Paytm is linked. Rows seen at last check: ${s.rowCount ?? '—'}.`;
  $('paytmStatus').className = 'msg ' + (s.needsLogin ? 'bad' : 'ok');
  $('account').textContent = s.loggedIn ? 'Verification is on.' : 'Log in to verify payments against invoices.';
  $('loginBox').hidden = s.loggedIn;
  $('logout').hidden = !s.loggedIn;

  $('rows').replaceChildren(...s.recent.map(r => {
    const tr = document.createElement('tr');
    [r.time, r.name, r.amountText, r.invoice, r.status].forEach((v, i) => {
      const td = tr.insertCell(); td.textContent = v ?? ''; if (i === 2) td.className = 'amt';
    });
    return tr;
  }));
  $('log').replaceChildren(...s.log.map(({ text, at }) => {
    const li = document.createElement('li');
    li.textContent = text + '  ·  ' + new Date(at).toLocaleString();
    return li;
  }));
}

$('unlock').onclick = async () => {
  const ok = await hub.call('unlock', $('pinEntry').value);
  say('lockMsg', ok ? '' : 'Wrong PIN.', false);
};
$('pinEntry').onkeydown = e => { if (e.key === 'Enter') $('unlock').click(); };

$('showPaytm').onclick = () => hub.call('showPaytm');
$('reloadPaytm').onclick = () => hub.call('reloadPaytm');
$('saveCfg').onclick = async () => {
  const ok = await hub.call('setConfig', { enabled: $('enabled').checked, minutes: Number($('minutes').value) });
  say('cfgMsg', ok ? 'Saved.' : 'Could not save.', ok);
};
$('send').onclick = async () => {
  const r = await hub.call('sendOtp', $('phone').value);
  say('srvMsg', r?.message, r?.ok);
};
$('verify').onclick = async () => {
  const r = await hub.call('verifyOtp', $('phone').value, $('otp').value);
  say('srvMsg', r?.message, r?.ok);
};
$('logout').onclick = () => hub.call('serverLogout');
$('savePin').onclick = async () => {
  const ok = await hub.call('setPin', $('newPin').value);
  $('newPin').value = '';
  say('pinMsg', ok ? 'PIN saved.' : 'Could not save.', ok);
};
$('clearLog').onclick = () => hub.call('clearLog');
$('saveAutoLogin').onclick = async () => {
  const ok = await hub.call('setAutoLogin', { paytmId: $('paytmId').value, password: $('paytmPw').value });
  $('paytmPw').value = '';
  say('autoLoginMsg', ok ? 'Saved.' : 'Could not save (encryption unavailable on this PC).', ok);
};
$('clearAutoLogin').onclick = async () => {
  await hub.call('clearAutoLogin');
  $('paytmId').value = ''; $('paytmPw').value = ''; $('paytmPw').placeholder = 'Paytm password';
  say('autoLoginMsg', 'Cleared.', true);
};

hub.onState(render);
hub.state().then(s => s && render(s));
