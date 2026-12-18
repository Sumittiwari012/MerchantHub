const $ = id => document.getElementById(id);
const time = ts => (ts ? new Date(ts).toLocaleTimeString() : '—');

function render(s) {
  const pill = $('pill');
  if (s.needsLogin) {
    pill.className = 'pill bad';
    pill.textContent = '⚠ Paytm login needed';
  } else {
    pill.className = 'pill ok';
    pill.textContent = `● Paytm linked · last check ${time(s.lastScan)}`;
  }
  $('verify').textContent = s.loggedIn ? 'Server verification: on' : 'Server verification: off';
  $('login').hidden = !(s.needsLogin && !s.paytmShown);
  $('back').hidden = !s.paytmShown;
}

$('login').onclick = () => hub.call('loginPaytm');
$('back').onclick = () => hub.call('backToPos');
$('refresh').onclick = () => hub.call('refreshCurrent');
$('settings').onclick = () => hub.call('openSettings');
hub.onState(render);
hub.state().then(s => s && render(s));
