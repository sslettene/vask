'use strict';
/* global vask */
const $ = (id) => document.getElementById(id);
let state = null;
let systemDark = true;
const here = vask.web ? 'Pi-en' : 'PC-en'; // hvem som gjør jobben der dette vises

function fmtDur(min) {
  min = Math.max(0, Math.round(min));
  const h = Math.floor(min / 60), m = min % 60;
  return h === 0 ? `${m} min` : `${h} t ${String(m).padStart(2, '0')} min`;
}
function fmtTime(t) { return new Date(t).toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit' }); }
function fmtW(w) { return w === null || w === undefined ? '–' : Math.round(w).toLocaleString('nb-NO') + ' W'; }
function fmtKr(kr) { return kr.toLocaleString('nb-NO', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' kr'; }
function fmtKwhNum(kwh) { return kwh.toLocaleString('nb-NO', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' kWh'; }
function fmtKwh(wh) { return (wh / 1000).toLocaleString('nb-NO', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' kWh'; }
function dayLabel(t) {
  const d = new Date(t); const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 86400000);
  if (diff === 0) return `I dag ${fmtTime(t)}`;
  if (diff === 1) return `I går ${fmtTime(t)}`;
  const w = d.toLocaleDateString('nb-NO', { weekday: 'long' });
  if (diff < 7) return w.charAt(0).toUpperCase() + w.slice(1);
  return d.toLocaleDateString('nb-NO', { day: 'numeric', month: 'short' });
}

function applyTheme() {
  const t = state && state.settings.theme;
  const dark = t === 'dark' ? true : t === 'light' ? false : systemDark;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function render() {
  if (!state) return;
  const s = state;
  applyTheme();

  // Status øverst
  const viaPi = s.pi && s.pi.status === 'ok';
  const chipDot = $('chip-dot'), chipText = $('chip-text');
  if (!s.online) { chipDot.className = 'dot bad'; chipText.textContent = 'Får ikke kontakt med pluggen'; }
  else if (s.settings.plugAlerts && s.scriptStatus === 'error') { chipDot.className = 'dot warn'; chipText.textContent = 'Pluggen er koblet til. Varselprogrammet svarer ikke'; }
  else if (s.settings.hue && s.hueStatus === 'notpaired') { chipDot.className = 'dot warn'; chipText.textContent = 'Pluggen er koblet til. Hue er ikke satt opp'; }
  else if (s.settings.hue && s.hueStatus === 'error') { chipDot.className = 'dot warn'; chipText.textContent = 'Pluggen er koblet til. Hue svarer ikke'; }
  else { chipDot.className = 'dot ok'; chipText.textContent = s.settings.hue && s.settings.hueKey ? 'Shelly og Hue er tilkoblet' : 'Pluggen er tilkoblet'; }
  if (viaPi) chipText.textContent += ' (via Raspberry Pi)';
  else if (s.pi && s.pi.status === 'nearby') chipText.textContent = 'En Raspberry Pi passer på. Koble til den under tannhjulet';
  else if (s.pi && s.pi.status === 'down' && s.online) { chipDot.className = 'dot warn'; chipText.textContent = 'Raspberry Pi svarer ikke. PC-en følger med i mellomtiden'; }

  const eyebrow = $('eyebrow'), big = $('big'), sub = $('sub');
  const now = Date.now();
  const elapsed = s.startedAt ? (now - s.startedAt) / 60000 : 0;
  const est = s.estimate;
  $('progress').hidden = !(s.state === 'running' && est);
  if (s.state === 'running') {
    eyebrow.textContent = 'Vasken går'; eyebrow.className = 'eyebrow running';
    if (est) {
      const left = Math.round(est.totalMin - elapsed);
      big.textContent = left >= 2 ? `ca. ${fmtDur(left)} igjen` : 'Snart ferdig';
      $('progress-fill').style.width = `${Math.min(100, (elapsed / est.totalMin) * 100)}%`;
      sub.textContent = `Startet ${fmtTime(s.startedAt)}, har gått ${fmtDur(elapsed)}. Ferdig ca. ${fmtTime(s.startedAt + est.totalMin * 60000)}.`;
    } else {
      big.textContent = fmtDur(elapsed);
      sub.textContent = `Startet ${fmtTime(s.startedAt)}. Maskinen trekker ${fmtW(s.power)} akkurat nå.`;
    }
  } else if (s.state === 'done') {
    eyebrow.textContent = 'Ferdig'; eyebrow.className = 'eyebrow done';
    big.textContent = 'Vasken er ferdig';
    const dur = fmtDur((s.finishedAt - s.startedAt) / 60000);
    sub.textContent = `Tok ${dur}. Ferdig ${fmtTime(s.finishedAt)}. Husk tøy i maskin.`;
  } else {
    eyebrow.textContent = 'Klar'; eyebrow.className = 'eyebrow';
    big.textContent = 'Ingen vask nå';
    sub.textContent = s.online ? `Appen merker selv når maskinen starter. Nå: ${fmtW(s.power)}.` : `Sjekk at ${here} og pluggen er på samme nett.`;
  }
  $('actions').hidden = s.state !== 'done';
  renderProgram(s);

  renderGraph(s.graph);
  renderHistory(s.history);
  renderStats(s.stats, s.settings);

  // Brytere
  document.querySelectorAll('[data-setting]').forEach((el) => { el.checked = !!s.settings[el.dataset.setting]; });
  $('plug-box').hidden = !(s.settings.plugAlerts && s.scriptStatus === 'ok');
  $('nag-text').textContent = `Ny påminnelse etter ${s.settings.nagMin} minutter`;
  $('rule-text').textContent = `strømmen har vært under ${s.settings.doneW} W i ${s.settings.doneMin} minutter`;
}

let programsFilled = false;
function renderProgram(s) {
  const row = $('prog-row'), sel = $('program');
  row.hidden = !(s.state === 'running' || s.state === 'done');
  if (row.hidden) return;
  if (!programsFilled) {
    const auto = document.createElement('option'); auto.value = ''; auto.textContent = 'Gjett selv'; sel.append(auto);
    for (const [label, list] of [['Mest brukt', s.programs.common], ['Andre program', s.programs.other]]) {
      const g = document.createElement('optgroup'); g.label = label;
      for (const name of list) { const o = document.createElement('option'); o.value = name; o.textContent = name; g.append(o); }
      sel.append(g);
    }
    for (const sp of s.spins) { const o = document.createElement('option'); o.value = sp; o.textContent = sp; $('spin').append(o); }
    programsFilled = true;
  }
  if (document.activeElement !== $('spin')) $('spin').value = s.spin || '1400';
  const est = s.estimate;
  if (s.state === 'running') {
    $('program-label').textContent = 'Program';
    if (document.activeElement !== sel) sel.value = s.program || '';
    $('prog-hint').textContent = s.program
      ? (est && est.basis === 'program-miele' ? 'Tid fra Miele til appen har målt dette programmet' : 'Tid fra deres egne vasker')
      : est ? (est.program ? `Ser ut som ${est.program}. Feil? Velg riktig program.` : 'Gjettet ut fra tidligere vasker. Velg program for bedre tid.')
      : 'Lærer av vaskene deres. Velg program for å få tid igjen med en gang.';
  } else {
    $('program-label').textContent = 'Hvilket program var det?';
    if (document.activeElement !== sel) sel.value = s.program || '';
    $('prog-hint').textContent = s.program ? 'Takk! Appen husker det til neste gang.' : (s.lastProgram ? `Appen tror ${s.lastProgram}.` : 'Velg, så lærer appen tiden.');
  }
}

function renderGraph(points) {
  const svg = $('graph');
  const real = points.filter((p) => p !== null);
  const top = real.length ? Math.max(...real) : 0;
  const max = Math.max(100, top);
  $('graph-max').textContent = `topp ${fmtW(top)}, siste 2 timer`;
  const n = points.length, W = 600, H = 120;
  const x = (i) => (i / (n - 1)) * W;
  const y = (p) => H - 2 - (p / max) * (H - 12);
  let html = `<line class="base" x1="0" y1="${H - 1}" x2="${W}" y2="${H - 1}" stroke-width="1"/>`;
  let seg = [];
  const flush = () => {
    if (seg.length > 1) {
      const pts = seg.map(([i, p]) => `${x(i).toFixed(1)},${y(p).toFixed(1)}`).join(' ');
      const area = `${x(seg[0][0]).toFixed(1)},${H} ${pts} ${x(seg[seg.length - 1][0]).toFixed(1)},${H}`;
      html += `<polygon class="area" points="${area}"/><polyline class="line" points="${pts}"/>`;
    }
    seg = [];
  };
  points.forEach((p, i) => { if (p === null) flush(); else seg.push([i, p]); });
  flush();
  svg.innerHTML = html;
}

function renderHistory(list) {
  const box = $('history');
  box.replaceChildren();
  if (!list.length) {
    const p = document.createElement('p'); p.className = 'empty';
    p.textContent = 'Ingen vasker ennå. De dukker opp her etter hvert.';
    box.append(p); return;
  }
  for (const w of list.slice(0, 3)) {
    const d = document.createElement('div'); d.className = 'item';
    const a = document.createElement('span'); a.className = 'small muted'; a.textContent = dayLabel(w.finishedAt);
    const b = document.createElement('strong'); b.textContent = fmtDur(w.durationMin);
    const c = document.createElement('span'); c.className = 'small muted'; c.textContent = `${fmtKr(w.cost.total)} · ${fmtKwh(w.energyWh)}`;
    d.append(a, b, c); box.append(d);
  }
}

function renderStats(st, settings) {
  const box = $('stats');
  box.replaceChildren();
  $('breakdown').replaceChildren();
  $('price-note').textContent = st.tariff ? `Priser for Vennesla, ${new Date().getFullYear()}` : 'Egne priser';
  if (!st.all.count) {
    const p = document.createElement('p'); p.className = 'empty';
    p.textContent = 'Kommer etter første vask.';
    box.append(p); return;
  }
  const tile = (label, big, small) => {
    const d = document.createElement('div'); d.className = 'item';
    const a = document.createElement('span'); a.className = 'small muted'; a.textContent = label;
    const b = document.createElement('strong'); b.textContent = big;
    const c = document.createElement('span'); c.className = 'small muted'; c.textContent = small;
    d.append(a, b, c); box.append(d);
  };
  const plural = (n) => `${n} ${n === 1 ? 'vask' : 'vasker'}`;
  const month = new Date().toLocaleDateString('nb-NO', { month: 'long' });
  tile(`I ${month}`, fmtKr(st.month.kr), `${plural(st.month.count)} · ${fmtKwhNum(st.month.kwh)}`);
  tile('Snitt per vask', fmtKr(st.avg.kr), `${fmtDur(st.avg.min)} · ${Math.round(st.avg.liters)} liter vann`);
  const since = new Date(st.since).toLocaleDateString('nb-NO', { day: 'numeric', month: 'short' });
  tile(`Totalt siden ${since}`, fmtKr(st.all.kr), `${plural(st.all.count)} · ${fmtKwhNum(st.all.kwh)}`);

  // Hva en vask koster, delt opp
  const parts = [
    ['Vaskemiddel', st.avg.soap, '--c4'],
    ['Vann og avløp', st.avg.water, '--c2'],
    ['Strøm', st.avg.power, '--c1'],
    ['Nettleie', st.avg.grid, '--c3'],
  ];
  const total = parts.reduce((x, p) => x + p[1], 0) || 1;
  const bd = $('breakdown');
  const t = document.createElement('strong'); t.className = 'small'; t.textContent = 'Dette koster en vask i snitt';
  const bar = document.createElement('div'); bar.className = 'bar'; bar.setAttribute('aria-hidden', 'true');
  const legend = document.createElement('div'); legend.className = 'legend';
  for (const [name, kr, col] of parts) {
    const seg = document.createElement('span'); seg.style.width = `${(kr / total) * 100}%`; seg.style.background = `var(${col})`; bar.append(seg);
    const li = document.createElement('span'); const dot = document.createElement('i'); dot.style.background = `var(${col})`;
    li.append(dot, `${name} ${fmtKr(kr)}`); legend.append(li);
  }
  bd.append(t, bar, legend);
}

let upd = null;
function renderUpdate() {
  if (!upd) return;
  const ready = upd.status === 'ready';
  $('update-banner').hidden = !ready;
  if (ready) {
    $('update-title').textContent = `Vask ${upd.latest} er klar`;
    $('update-notes').textContent = upd.notes || 'Trykk for å oppdatere. Appen starter på nytt på et par sekunder.';
  }
  const when = upd.checkedAt ? ` Sist sjekket ${fmtTime(upd.checkedAt)}.` : '';
  const text = {
    idle: `Du har versjon ${upd.current}.`,
    checking: 'Ser etter oppdatering …',
    uptodate: `Du har nyeste versjon (${upd.current}).${when}`,
    downloading: `Laster ned versjon ${upd.latest} …`,
    waiting: `Versjon ${upd.latest} er klar, og tas i bruk av seg selv når ingen vask går.`,
    ready: `Versjon ${upd.latest} er klar til å installeres.`,
    error: `Fikk ikke sjekket: ${upd.error}`,
  }[upd.status] || '';
  $('update-status').textContent = text;
}

function msg(el, text, kind) { el.textContent = text; el.className = `small hint ${kind || ''}`; }

// ---------- Innstillinger ----------
const FIELDS = ['shellyIp', 'hueIp', 'doneW', 'doneMin', 'startW', 'startSec', 'nagMin', 'maxNags', 'priceOre', 'gridDayOre', 'gridNightOre', 'waterKrM3', 'waterL', 'soapKr', 'theme'];

async function openSettings() {
  const s = state.settings;
  FIELDS.forEach((k) => { $(k).value = s[k]; });
  $('openAtLogin').checked = !!s.openAtLogin;
  $('plugAlerts').checked = !!s.plugAlerts;
  $('autoPrices').checked = s.autoPrices !== false;
  $('manual-prices').hidden = s.autoPrices !== false;
  updatePlugState();
  $('topic').textContent = s.ntfyTopic;
  ['hue-msg', 'phone-msg', 'save-msg', 'pi-msg'].forEach((id) => msg($(id), ''));
  updateHueState();
  updatePiState();
  $('settings').hidden = false;
  $('shellyIp').focus();
  if (s.hueKey) loadRooms();
}
function closeSettings() { $('settings').hidden = true; $('settings-btn').focus(); }

function updatePlugState() {
  const s = state;
  const t = !s.settings.plugAlerts ? `Av. Varslene sendes fra ${here}, og bare når den er på.`
    : s.scriptStatus === 'ok' ? 'Varselprogrammet kjører på pluggen.'
    : s.scriptStatus === 'error' ? `Fikk ikke lagt inn programmet på pluggen. ${here} sender varslene i mellomtiden.`
    : 'Legger inn programmet på pluggen …';
  msg($('plug-state'), t, s.settings.plugAlerts && s.scriptStatus === 'error' ? 'err' : '');
  if (s.settings.plugAlerts && s.scriptStatus === 'ok') {
    vask.plugStatus().then((r) => {
      if (!r.ok || !r.status || !r.status.phone) return;
      const p = r.status.phone;
      const ago = fmtDur((r.status.up - p.at) / 60);
      const extra = p.ok ? ` Siste varsel til telefonen ble sendt for ${ago} siden.` : ` Siste varsel til telefonen feilet (kode ${p.code}) for ${ago} siden.`;
      msg($('plug-state'), t + extra, p.ok ? '' : 'err');
    });
  }
}

function updatePiState() {
  const p = state.pi || { status: 'none' };
  $('pi-state').textContent = {
    none: 'Ikke koblet til. En Raspberry Pi kan passe på vaskemaskinen hele døgnet, så PC-en kan være av.',
    ok: `Pi-en passer på vaskemaskinen (Vask ${p.version} på ${p.url}). PC-en viser det den ser.`,
    nearby: `En Raspberry Pi passer alt på vaskemaskinen (${p.near}). Koble til for å se det samme her.`,
    connecting: 'Ser etter Pi-en …',
    down: 'Pi-en svarer ikke. PC-en gjør jobben til den er tilbake.',
  }[p.status];
  $('pi-field').hidden = $('pi-pair').hidden = !['none', 'nearby'].includes(p.status);
  $('pi-unpair').hidden = ['none', 'nearby'].includes(p.status);
}

function updateHueState() {
  const s = state.settings;
  $('hue-state').textContent = s.hueKey ? 'Koblet til broen.' : 'Ikke koblet til ennå. Trykk på den store knappen på broen, og så «Koble til Hue» her innen 30 sekunder.';
  $('hue-test').disabled = !s.hueKey;
}

async function loadRooms() {
  const r = await vask.hueRooms();
  const sel = $('hueRoom');
  if (!r.ok) { $('room-field').hidden = true; return; }
  sel.replaceChildren();
  const all = document.createElement('option'); all.value = ''; all.textContent = 'Alle lys'; sel.append(all);
  for (const room of r.rooms) { const o = document.createElement('option'); o.value = room.id; o.textContent = room.name; sel.append(o); }
  sel.value = state.settings.hueRoom || '';
  $('room-field').hidden = false;
}

async function saveSettings() {
  const patch = {};
  FIELDS.forEach((k) => { patch[k] = $(k).value; });
  patch.openAtLogin = $('openAtLogin').checked;
  patch.plugAlerts = $('plugAlerts').checked;
  patch.autoPrices = $('autoPrices').checked;
  if (!$('room-field').hidden) patch.hueRoom = $('hueRoom').value;
  try { state = await vask.saveSettings(patch); } catch (e) { msg($('save-msg'), e.message, 'err'); return; }
  render();
  msg($('save-msg'), 'Lagret', 'good');
  setTimeout(closeSettings, 500);
}

async function init() {
  systemDark = await vask.isDark();
  $('version').textContent = `Vask ${await vask.version()}`;
  upd = await vask.updateState(); renderUpdate();
  vask.onUpdate((u) => { upd = u; renderUpdate(); });
  $('update-now').addEventListener('click', () => { $('update-now').disabled = true; vask.updateInstall(); });
  $('update-check').addEventListener('click', async () => { upd = await vask.updateCheck(); renderUpdate(); });
  state = await vask.getState();
  render();
  vask.onState((s) => { state = s; render(); if (!$('settings').hidden) { updatePlugState(); updatePiState(); } });
  vask.onTheme((d) => { systemDark = d; applyTheme(); });
  setInterval(render, 15000); // tiden teller selv om strømmen står stille

  document.querySelectorAll('[data-setting]').forEach((el) => {
    el.addEventListener('change', async () => { state = await vask.saveSettings({ [el.dataset.setting]: el.checked }); render(); });
  });
  const pick = async (el) => { state = await vask.setProgram($('program').value, $('spin').value); render(); el.blur(); };
  $('program').addEventListener('change', () => pick($('program')));
  $('spin').addEventListener('change', () => pick($('spin')));
  $('ack-btn').addEventListener('click', async () => { state = await vask.ack(); render(); });
  $('theme-btn').addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    state = await vask.saveSettings({ theme: next }); render();
  });
  $('settings-btn').addEventListener('click', openSettings);
  $('close-settings').addEventListener('click', closeSettings);
  $('settings').addEventListener('click', (e) => { if (e.target === $('settings')) closeSettings(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('settings').hidden) closeSettings(); });
  $('save-settings').addEventListener('click', saveSettings);
  $('autoPrices').addEventListener('change', () => { $('manual-prices').hidden = $('autoPrices').checked; });

  $('pi-pair').addEventListener('click', async () => {
    const btn = $('pi-pair'); btn.disabled = true;
    msg($('pi-msg'), 'Kobler til …');
    const r = await vask.piPair($('piAddress').value);
    btn.disabled = false;
    state = await vask.getState(); render(); updatePiState();
    msg($('pi-msg'), r.ok ? 'Koblet til! Innstillinger og historikk er kopiert til Pi-en.' : r.error, r.ok ? 'good' : 'err');
  });
  $('pi-unpair').addEventListener('click', async () => {
    msg($('pi-msg'), 'Kobler fra …');
    const r = await vask.piUnpair();
    state = await vask.getState(); render(); updatePiState();
    msg($('pi-msg'), r.told ? 'Koblet fra. Pi-en fortsetter å passe på vaskemaskinen.' : 'Koblet fra her, men Pi-en svarte ikke.', r.told ? '' : 'err');
  });

  $('hue-pair').addEventListener('click', async () => {
    const btn = $('hue-pair'); btn.disabled = true;
    await vask.saveSettings({ hueIp: $('hueIp').value });
    msg($('hue-msg'), 'Venter på trykk på broen …');
    const r = await vask.huePair();
    btn.disabled = false;
    state = await vask.getState(); updateHueState();
    if (r.ok) { msg($('hue-msg'), 'Koblet til! Velg lys under og trykk Test blink.', 'good'); loadRooms(); }
    else msg($('hue-msg'), r.error, 'err');
  });
  $('hue-test').addEventListener('click', async () => {
    if (!$('room-field').hidden) await vask.saveSettings({ hueRoom: $('hueRoom').value });
    msg($('hue-msg'), 'Blinker …');
    const r = await vask.testBlink();
    msg($('hue-msg'), r.ok ? 'Blinket du så det?' : r.error, r.ok ? 'good' : 'err');
  });
  $('send-link').addEventListener('click', async () => {
    msg($('link-msg'), 'Sender …');
    const r = await vask.sendPhoneLink();
    msg($('link-msg'), r.ok ? 'Sendt! Se etter varselet «Vask på telefonen».' : `Feilet: ${r.error}`, r.ok ? 'good' : 'err');
  });
  $('copy-topic').addEventListener('click', async () => { await vask.copy(state.settings.ntfyTopic); msg($('phone-msg'), 'Kopiert', 'good'); });
  $('phone-test').addEventListener('click', async () => {
    msg($('phone-msg'), 'Sender …');
    const r = await vask.testPhone();
    msg($('phone-msg'), r.ok ? 'Sendt! Sjekk telefonen.' : `Feilet: ${r.error}`, r.ok ? 'good' : 'err');
  });
  $('test-all').addEventListener('click', async () => {
    const out = $('test-msg'); out.textContent = 'Tester …';
    const s = state.settings; const res = [];
    if (s.pc) { await vask.testPc(); res.push('PC'); }
    if (s.plugAlerts && state.scriptStatus === 'ok' && (s.phone || (s.hue && s.hueKey))) {
      const what = [s.phone ? 'telefon' : null, s.hue && s.hueKey ? 'Hue' : null].filter(Boolean).join(' og ');
      const r = await vask.testPlug(); res.push(r.ok ? `${what} fra pluggen` : 'pluggen svarte ikke');
    } else {
      if (s.phone) { const r = await vask.testPhone(); res.push(r.ok ? 'telefon' : 'telefon feilet'); }
      if (s.hue && s.hueKey) { const r = await vask.testBlink(); res.push(r.ok ? 'Hue' : 'Hue feilet'); }
    }
    out.textContent = res.length ? `Sendt: ${res.join(', ')}` : 'Alle varsler er slått av';
  });
}

init();
