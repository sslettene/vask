'use strict';
// Lar skjermbildet fra PC-appen (renderer/) virke i en vanlig nettleser, med Pi-en i den andre enden.
// Gjør det samme som preload.js gjør i PC-appen.
(() => {
  document.documentElement.classList.add('web');
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) { /* privat modus */ } } };
  const $ = (id) => document.getElementById(id);
  let last = null, listener = () => {}, updListener = () => {}, version = null;

  async function call(path, body) {
    const r = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `Pi-en svarte ${r.status}`);
    return j;
  }
  const doIt = (what) => call('api/do', { what }).catch((e) => ({ ok: false, error: e.message }));

  async function getState() {
    let s;
    try { s = await call('api/dash'); } catch (e) { if (!last) throw e; return { ...last, online: false }; }
    if (version && version !== s.version) location.reload(); // Pi-en har fått ny versjon
    version = s.version;
    s.settings.theme = store.get('vask-tema') || 'system';
    // Klokken på telefonen kan gå litt feil i forhold til Pi-en
    const skew = Date.now() - s.now;
    for (const k of ['startedAt', 'finishedAt']) if (s[k]) s[k] += skew;
    last = s;
    $('setup').hidden = s.ready;
    if (!s.ready && !setupShown) { setupShown = true; showSetup(); }
    updListener(s.update);
    return s;
  }
  async function refresh() { try { listener(await getState()); } catch (_) { /* prøver igjen */ } }

  // ---- første gang ----
  let setupShown = false;
  const say = (text, kind) => { $('setup-msg').textContent = text; $('setup-msg').className = `small hint ${kind || ''}`; };
  async function showSetup() {
    say('Ser etter oppsettet deres på pluggen …');
    try {
      const r = await call('api/setup');
      $('setup-plug').hidden = !r.found; $('setup-address').hidden = r.online; $('setup-ip').value = r.shellyIp;
      if (r.found) $('setup-found').textContent = `Varsel på telefonen${r.found.hue ? ' og blink i Hue' : ''} fortsetter som før. Ingen koder å skrive inn.`;
      say('');
    } catch (e) { say(e.message, 'err'); }
  }
  async function setup(btn, body) {
    btn.disabled = true; say('Setter opp …');
    try { const r = await call('api/setup', body); say(''); await refresh(); if (r.note) $('test-msg').textContent = r.note; } catch (e) { say(e.message, 'err'); }
    btn.disabled = false;
  }
  $('setup-use').addEventListener('click', () => setup($('setup-use'), { from: 'plug' }));
  $('setup-start').addEventListener('click', () => setup($('setup-start'), { from: 'new', topic: $('setup-topic').value }));
  $('setup-retry').addEventListener('click', async () => {
    try { await call('api/plug-address', { shellyIp: $('setup-ip').value }); await showSetup(); } catch (e) { say(e.message, 'err'); }
  });

  // ---- historikk fra PC-en ----
  $('history-file').addEventListener('change', async (ev) => {
    const out = $('history-msg'), f = ev.target.files[0];
    if (!f) return;
    out.className = 'small hint'; out.textContent = 'Henter inn …';
    try {
      const r = await call('api/history', { history: JSON.parse(await f.text()) });
      out.className = 'small hint good'; out.textContent = r.added ? `La til ${r.added} vasker.` : 'Alle vaskene i filen var her fra før.';
      refresh();
    } catch (e) { out.className = 'small hint err'; out.textContent = e instanceof SyntaxError ? 'Dette er ikke en historikkfil fra Vask' : e.message; }
    ev.target.value = '';
  });
  $('theme-system').textContent = 'Følg telefonen eller PC-en';

  window.vask = {
    web: true,
    getState,
    async saveSettings(patch) {
      if (patch.theme) store.set('vask-tema', patch.theme);
      const rest = { ...patch }; for (const k of ['theme', 'openAtLogin', 'pc']) delete rest[k];
      if (Object.keys(rest).length) await call('api/web-settings', { patch: rest });
      return getState();
    },
    ack: async () => { await call('api/ack', {}); return getState(); },
    setProgram: async (program, spin) => { await call('api/program', { program, spin }); return getState(); },
    huePair: () => doIt('hue-pair'), hueRooms: () => doIt('hue-rooms'), testBlink: () => doIt('test-blink'), testPhone: () => doIt('test-phone'),
    testPlug: () => doIt('test-plug'), sendPhoneLink: () => doIt('send-link'), plugStatus: () => doIt('plug-status'),
    async copy(text) {
      try { await navigator.clipboard.writeText(text); } catch (_) { // krever https i noen nettlesere
        const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
      }
    },
    isDark: async () => dark.matches,
    version: async () => version || (await getState()).version,
    updateState: async () => (last || await getState()).update,
    updateCheck: async () => { const u = await doIt('update-check'); return u.status ? u : { status: 'error', error: u.error }; },
    onUpdate: (fn) => { updListener = fn; },
    onState: (fn) => { listener = fn; },
    onTheme: (fn) => dark.addEventListener('change', () => fn(dark.matches)),
  };
  setInterval(() => { if (!document.hidden) refresh(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
})();
