const $ = id => document.getElementById(id);
let chosen = '';

function render(list) {
  const box = $('list');
  if (!list || !list.length) {
    box.innerHTML = '<div class="empty">No COM ports found. Plug in the display and wait a moment…</div>';
    $('ok').disabled = true; return;
  }
  if (!list.some(p => p.portId === chosen)) chosen = '';
  box.replaceChildren(...list.map(p => {
    const l = document.createElement('label');
    const r = document.createElement('input');
    r.type = 'radio'; r.name = 'p'; r.checked = p.portId === chosen;
    r.onchange = () => { chosen = p.portId; $('ok').disabled = false; };
    const t = document.createElement('span');
    t.textContent = ' ' + (p.displayName || p.portName || 'Serial port');
    const s = document.createElement('small');
    s.textContent = [p.portName, p.vendorId ? `VID ${p.vendorId}` : '', p.productId ? `PID ${p.productId}` : '']
      .filter(Boolean).join(' · ');
    l.append(r, t, s);
    return l;
  }));
  $('ok').disabled = !chosen;
}

$('ok').onclick = () => chosen && ports.choose(chosen);
$('cancel').onclick = () => window.close();
ports.onList(render);
ports.list().then(render);
