'use strict';
// Hjernen i appen: leser pluggen, holder styr på vasken og sender varsler.
// Ingen Electron her, så den kan testes for seg selv.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { WashMonitor } = require('./monitor');
const dev = require('./devices');
const { buildScript, scriptTag, SCRIPT_NAME, SCRIPT_VERSION, TEXT, readConfig } = require('./plugscript');
const { washCost, tariffAt } = require('./prices');
const { COMMON, OTHER, SPINS, estimate } = require('./programs');

function randomTopic() {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  let s = '';
  for (const b of crypto.randomBytes(10)) s += abc[b % abc.length];
  return `vask-${s}`;
}

const DEFAULTS = {
  shellyIp: '192.168.87.200',
  hueIp: '192.168.87.89',
  hueKey: '',
  hueRoom: '',
  ntfyServer: 'https://ntfy.sh',
  ntfyTopic: '',
  hue: true,
  phone: true,
  pc: true,
  nag: true,
  startW: 15,     // over dette regnes maskinen som i gang ...
  startSec: 30,   // ... når det varer så mange sekunder
  doneW: 5,       // under dette regnes maskinen som stille ...
  doneMin: 3,     // ... og ferdig når det varer så mange minutter
  nagMin: 15,
  maxNags: 1,
  pollSec: 5,
  theme: 'system', // 'system' | 'dark' | 'light'
  openAtLogin: true,
  plugAlerts: true, // pluggen sender selv varsel til telefon og blinker Hue
  autoPrices: true, // følg prisene for Vennesla (bytter selv ved nyttår)
  priceOre: 50,     // egne priser, brukes bare når autoPrices er av
  gridDayOre: 45,
  gridNightOre: 30,
  waterKrM3: 53.02,
  waterL: 50,       // liter vann per vask (korte vasker regnes som 35)
  soapKr: 3,        // vaskemiddel og tøymykner per vask, anslag
  piUrl: '',        // adressen til Raspberry Pi-en, når PC-en er koblet til en
  piKey: '',        // felles hemmelighet mellom PC og Pi, lages når de kobles sammen
};

// Disse gjelder bare denne maskinen. Alt annet er felles for PC og Pi.
const LOCAL_KEYS = ['theme', 'openAtLogin', 'pc', 'piUrl', 'piKey'];
const SHARED_KEYS = Object.keys(DEFAULTS).filter((k) => !LOCAL_KEYS.includes(k));
// Det maskinen har funnet ut om pluggen og lampene, som den andre også trenger
const SHARED_INTERNAL = ['_scriptId', '_hueLights', '_hueNums', '_hueV1'];

// To målinger av samme vask? PC og Pi kan ha startet målingen litt ulikt.
const sameWash = (a, b) => !!a && !!b && Math.abs(a - b) < 10 * 60000;
const overlaps = (a, b) => a.startedAt < b.finishedAt && b.startedAt < a.finishedAt;

// Endringer i disse gjør at programmet på pluggen må oppdateres
const SCRIPT_KEYS = ['plugAlerts', 'ntfyServer', 'ntfyTopic', 'phone', 'hue', 'hueIp', 'hueKey', 'hueRoom', 'startW', 'startSec', 'doneW', 'doneMin', 'nag', 'nagMin', 'maxNags', 'shellyIp'];

function formatDuration(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return `${h} t ${String(m).padStart(2, '0')} min`;
}

class Core extends EventEmitter {
  constructor(dataDir, { notifyPc = () => {}, now = () => Date.now(), timers = { setTimeout, clearTimeout }, role = 'pc' } = {}) {
    super();
    this.dataDir = dataDir;
    this.notifyPc = notifyPc;
    this.now = now;
    this.timers = timers;
    this.role = role;       // 'pc' eller 'pi'
    this.follower = false;  // true når en Pi gjør jobben og denne bare viser fram
    this.link = null;       // koblingen til Pi-en (bare på PC, se link.js)
    this.pageUrl = null;    // adressen til Pi-ens egen side (bare på Pi)
    fs.mkdirSync(dataDir, { recursive: true });
    this.settings = { ...DEFAULTS, ...this.readJson('settings.json', {}) };
    // En Pi får emnet fra PC-en når de kobles sammen, og skal ikke finne på et eget
    if (!this.settings.ntfyTopic && role !== 'pi') { this.settings.ntfyTopic = randomTopic(); this.saveSettings(); }
    // Versjon 1.1: mas etter 15 minutter er på som standard
    if ((this.settings._v || 1) < 2) {
      Object.assign(this.settings, { nag: true, nagMin: 15, maxNags: 1, _v: 2 });
      this.saveSettings();
    }
    // Versjon 1.5: full pris med nettleie, vann og vaskemiddel
    if (this.settings._v < 3) {
      delete this.settings.gridOre;
      Object.assign(this.settings, { autoPrices: true, priceOre: 50, gridDayOre: 45, gridNightOre: 30, waterKrM3: 53.02, waterL: 50, soapKr: 3, _v: 3 });
      this.saveSettings();
    }
    this.history = this.readJson('history.json', []);
    this.historyRev = `${crypto.randomBytes(4).toString('hex')}-0`;
    this.samples = []; // { t, p } siste 3 timer
    this.power = null;
    this.hueStatus = this.settings.hueKey ? 'unknown' : 'notpaired';
    this.lastError = null;
    const savedWash = this.readJson('wash.json', null);
    this.monitor = new WashMonitor(this.settings, savedWash);
    // Strømkurven for vasken som går nå (høyeste watt per 30 sek) og valgt program
    const resumed = this.monitor.state !== 'idle';
    this.curProfile = resumed && savedWash && Array.isArray(savedWash.profile) ? savedWash.profile : [];
    this.curProgram = resumed && savedWash ? savedWash.program || null : null;
    this.curSpin = resumed && savedWash ? savedWash.spin || null : null;
    this.uncertain = !!(resumed && savedWash && savedWash.uncertain);
    this.seenAt = resumed && savedWash ? savedWash.seenAt || null : null; // siste måling
    this.listen();
    this.pollTimer = null;
    this.stopped = true;
    this.scriptStatus = this.settings.plugAlerts ? 'unknown' : 'off';
    this.syncing = null;
    this.syncTimer = null;
    this.polls = 0;
  }

  listen() {
    this.monitor.on('change', (ev) => this.onChange(ev));
    this.monitor.on('online', () => this.emitState());
  }

  file(name) { return path.join(this.dataDir, name); }
  readJson(name, fallback) {
    try { return JSON.parse(fs.readFileSync(this.file(name), 'utf8')); } catch (_) { return fallback; }
  }
  writeJson(name, value) {
    const tmp = this.file(name + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, this.file(name));
  }
  saveSettings() { this.writeJson('settings.json', this.settings); }
  saveHistory() {
    const [boot, n] = this.historyRev.split('-');
    this.historyRev = `${boot}-${Number(n) + 1}`;
    this.writeJson('history.json', this.history);
  }

  updateSettings(patch) {
    const allowed = Object.keys(DEFAULTS);
    for (const k of Object.keys(patch || {})) {
      if (!allowed.includes(k)) continue;
      const def = DEFAULTS[k];
      let v = patch[k];
      if (typeof def === 'number') { v = Number(v); if (!Number.isFinite(v) || v < 0) continue; }
      if (typeof def === 'boolean') v = !!v;
      if (typeof def === 'string') v = String(v).trim();
      this.settings[k] = v;
    }
    this.monitor.settings = this.settings;
    const shared = Object.keys(patch || {}).some((k) => SHARED_KEYS.includes(k));
    if (shared) this.settings._sharedAt = this.now();
    this.saveSettings();
    if (shared && this.link) this.link.pushSettings();
    if (Object.keys(patch || {}).some((k) => SCRIPT_KEYS.includes(k))) this.scheduleSync();
    this.emitState();
  }

  scheduleSync(ms = 1500) {
    if (this.syncTimer) this.timers.clearTimeout(this.syncTimer);
    this.syncTimer = this.timers.setTimeout(() => { this.syncTimer = null; this.syncScript(); }, ms);
  }

  // Sørger for at programmet på pluggen er installert, oppdatert og kjører
  async syncScript(force = false) {
    if (this.follower) return force ? this.link.command('/api/sync-plug') : { ok: true }; // Pi-en passer på pluggen
    if (this.link && await this.link.nearby()) { this.scriptStatus = 'ok'; return { ok: true }; } // en Pi vi ikke er koblet til, gjør jobben
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      const s = this.settings;
      try {
        if (!s.plugAlerts) {
          const cur = await dev.scriptRunning(s.shellyIp, SCRIPT_NAME).catch(() => null);
          if (cur && cur.running) await dev.shellyRpc(s.shellyIp, 'Script.Stop', { id: cur.id });
          this.scriptStatus = 'off';
          return { ok: true };
        }
        let hueLights = [], hueNums = [], hueV1 = false, hueUnknown = false;
        if (s.hue && s.hueKey) {
          try {
            const lights = await dev.hueLights(s.hueIp, s.hueKey, s.hueRoom);
            this.hueStatus = 'ok';
            hueLights = lights.map((l) => l.id);
            hueNums = lights.map(dev.v1Number).filter(Boolean);
            hueV1 = hueNums.length === lights.length && await dev.hueV1Works(s.hueIp, s.hueKey);
          } catch (_) { this.hueStatus = 'error'; hueLights = s._hueLights || []; hueNums = s._hueNums || []; hueV1 = !!s._hueV1; hueUnknown = !s._hueLights; }
        }
        const code = buildScript({ ...s, hueLights, hueNums, hueV1 });
        const cur = await dev.scriptRunning(s.shellyIp, SCRIPT_NAME);
        // Spør pluggen hva den faktisk kjører, for en annen maskin kan ha lagt inn noe siden sist
        let on = null;
        if (cur && cur.running) {
          try { on = JSON.parse(await dev.scriptEval(s.shellyIp, cur.id, 'status()')); } catch (_) { /* svarer ikke */ }
        }
        const right = !!on && (on.h === scriptTag(code) || on.v > SCRIPT_VERSION); // et nyere program får ligge
        // Et bytte nullstiller pluggen. Midt i en vask ville den glemt å si fra, så da venter vi.
        const washing = (on ? on.state : this.monitor.state) !== 'idle';
        // Vet vi ikke hvilke lamper som finnes, ville et bytte slått av blinkingen
        const wait = !!cur && cur.running && !force && (washing || hueUnknown);
        this.scriptPending = !right && wait;
        if (force || !cur || !cur.running || (!right && !wait)) {
          const id = await dev.installScript(s.shellyIp, SCRIPT_NAME, code);
          s._scriptId = id; s._hueLights = hueLights; s._hueNums = hueNums; s._hueV1 = hueV1;
          this.saveSettings();
        } else if (s._scriptId !== cur.id) {
          s._scriptId = cur.id;
          this.saveSettings();
        }
        this.scriptStatus = 'ok';
        return { ok: true };
      } catch (e) {
        this.scriptStatus = 'error';
        this.emit('log', 'Pluggprogram: ' + e.message);
        return { ok: false, error: e.message };
      } finally {
        this.syncing = null;
        this.emitState();
      }
    })();
    return this.syncing;
  }

  // Hva programmet på pluggen sier om seg selv (siste varsel til telefonen osv.)
  async plugStatus() {
    const s = this.settings;
    if (!s.plugAlerts || s._scriptId === undefined) return { ok: false };
    try { return { ok: true, status: JSON.parse(await dev.scriptEval(s.shellyIp, s._scriptId, 'status()')) }; }
    catch (e) { return { ok: false, error: e.message }; }
  }

  async testPlug() {
    try {
      await this.syncScript();
      if (this.scriptStatus !== 'ok') return { ok: false, error: 'Programmet på pluggen svarer ikke' };
      await dev.scriptEval(this.settings.shellyIp, this.settings._scriptId, 'testAlert()');
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  start() {
    this.stopped = false;
    if (this.link) this.link.start();
    this.poll();
  }
  stop() {
    this.stopped = true;
    if (this.pollTimer) this.timers.clearTimeout(this.pollTimer);
    if (this.link) this.link.stop();
  }

  async poll() {
    if (this.stopped) return;
    if (this.follower) { this.nextPoll(); return; } // Pi-en måler
    let p = null;
    try {
      p = await dev.readShellyPower(this.settings.shellyIp);
      p = Math.max(0, Math.round(p * 10) / 10);
      this.lastError = null;
    } catch (e) {
      this.lastError = 'Får ikke kontakt med pluggen';
    }
    if (this.stopped) return;
    if (this.follower) { this.nextPoll(); return; } // Pi-en svarte mens vi målte
    this.tick(p);
    if (p !== null && this.settings.plugAlerts && (this.polls % 120 === 0 || this.scriptStatus !== 'ok') && !this.syncing && !this.syncTimer) {
      this.syncScript();
    }
    this.polls++;
    this.nextPoll();
  }
  nextPoll() {
    if (!this.stopped) this.pollTimer = this.timers.setTimeout(() => this.poll(), this.settings.pollSec * 1000);
  }

  // Én måling inn (brukes også av testene)
  tick(p) {
    const t = this.now();
    this.power = p;
    if (p !== null) {
      this.samples.push({ t, p });
      const cutoff = t - 3 * 3600 * 1000;
      while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift();
    }
    const m = this.monitor;
    // Et langt hull i målingene (strømbrudd, PC i dvale) gjør at vi ikke vet hvor lenge vasken varte
    if (p !== null) {
      // Går maskinen alt når vi begynner å måle, vet vi ikke når vasken startet
      if (!this.seenAt) this.joinedLate = m.state === 'idle' && p >= this.settings.startW;
      else if (m.state === 'idle' && p < this.settings.startW) this.joinedLate = false;
      if (m.state === 'running' && this.seenAt && t - this.seenAt > 10 * 60000) this.uncertain = true;
      this.seenAt = t;
    }
    m.sample(p, t);
    if (m.state === 'running' && (!this.lastStatusAt || t - this.lastStatusAt >= 5 * 60000 || this.estimateMoved(t))) this.postStatus();
    if (m.state === 'done' && m.finishedAt && (!this.lastAckCheck || t - this.lastAckCheck >= 30000)) {
      this.lastAckCheck = t;
      dev.ackSince(this.settings.ntfyServer, this.settings.ntfyTopic, m.finishedAt)
        .then((yes) => { if (yes && this.monitor.state === 'done') this.acknowledge(); })
        .catch(() => {});
    }
    if (m.state === 'running' && p !== null && m.startedAt) {
      const i = Math.floor((t - m.startedAt) / 30000);
      if (i >= 0 && i < 1440) {
        const grew = i >= this.curProfile.length;
        while (this.curProfile.length <= i) this.curProfile.push(0);
        this.curProfile[i] = Math.max(this.curProfile[i], Math.round(p));
        if (grew && i % 2 === 0) this.saveWash(); // lagre hvert minutt, så omstart ikke mister kurven
      }
    }
    this.emitState();
  }

  // ---- Telefonsiden ----
  phoneLink() { return `https://sslettene.github.io/vask/#${this.settings.ntfyTopic}`; }

  async sendPhoneLink() {
    try {
      await dev.sendLink(this.settings.ntfyServer, this.settings.ntfyTopic, 'Vask på telefonen', 'Trykk for å åpne. Legg den så til på Hjem-skjermen.', this.phoneLink());
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // Har anslaget endret seg nok til å si fra med en gang? Høyst én gang i minuttet.
  estimateMoved(t) {
    if (t - this.lastStatusAt < 60000) return false;
    const est = this.estimateNow();
    if (!est) return false;
    const last = this.lastSent;
    return !last || last.program !== est.program || Math.abs(last.total - est.totalMin) >= 3;
  }

  postStatus(extra = {}) {
    const s = this.settings;
    if (!s.ntfyTopic || this.follower || (this.link && this.link.near)) return;
    const m = this.monitor;
    const est = this.estimateNow();
    this.lastSent = est ? { total: est.totalMin, program: est.program } : null;
    const body = { src: this.role, url: this.pageUrl || undefined, state: m.state, startedAt: m.startedAt || undefined, finishedAt: m.finishedAt || undefined,
      program: this.curProgram || (est && est.program) || undefined, spin: this.curSpin || undefined,
      estTotal: est ? est.totalMin : undefined, guessed: est ? est.basis === 'gjettet' : undefined,
      power: m.state === 'running' && this.power !== null ? Math.round(this.power) : undefined, ...extra };
    this.lastStatusAt = this.now();
    dev.sendStatus(s.ntfyServer, s.ntfyTopic, body).catch((e) => this.emit('log', 'Status: ' + e.message));
  }

  saveWash() {
    this.writeJson('wash.json', { ...this.monitor.snapshot(), profile: this.curProfile, program: this.curProgram, spin: this.curSpin, uncertain: this.uncertain, seenAt: this.seenAt });
  }

  // Velg eller rett programmet for vasken som går, eller for vasken som nettopp ble ferdig
  setProgram(name, spin) {
    if (this.follower) return this.link.command('/api/program', { program: name || '', spin: spin || '' });
    const prog = name || null;
    const sp = spin && spin !== '1400' ? spin : null;
    const st = this.monitor.state;
    if (st === 'running') { this.curProgram = prog; this.curSpin = sp; this.saveWash(); }
    else if (this.history.length && (st === 'done' || this.now() - this.history[0].finishedAt < 6 * 3600 * 1000)) {
      this.curProgram = prog;
      this.curSpin = sp;
      this.history[0].program = prog;
      this.history[0].spin = sp;
      this.saveHistory();
      if (st === 'done') {
        this.saveWash();
        const w = this.history[0];
        this.postStatus({ dur: w.durationMin, kr: this.costOf(w).total });
      }
    }
    if (st === 'running') this.postStatus();
    this.emitState();
  }

  estimateNow() {
    const m = this.monitor;
    if (m.state !== 'running' || !m.startedAt) return null;
    return estimate({ profile: this.curProfile, elapsedMin: (this.now() - m.startedAt) / 60000, program: this.curProgram, spin: this.curSpin, history: this.history });
  }

  onChange(ev) {
    if (ev.type === 'started') { this.uncertain = !!this.joinedLate; this.joinedLate = false; this.curProfile = []; this.curProgram = null; this.curSpin = null; }
    if (ev.type === 'finished') {
      ev.wash.cost = washCost(ev.wash, this.settings); // lagres, så nye priser ikke endrer gamle vasker
      ev.wash.profile = this.curProfile.slice();
      const guessed = estimate({ profile: ev.wash.profile, elapsedMin: ev.wash.durationMin, program: null, history: this.history });
      ev.wash.program = this.curProgram || null;            // det dere har valgt
      ev.wash.spin = this.curSpin || null;                   // null betyr 1400
      ev.wash.guess = guessed ? guessed.program : null;     // det appen trodde
      if (this.uncertain) ev.wash.uncertain = true;
      this.history.unshift(ev.wash);
      this.history = this.history.slice(0, 2000);
      this.saveHistory();
      this.alert(TEXT.doneTitle, TEXT.doneBody, { blink: true, since: ev.wash.startedAt, check: true });
    } else if (ev.type === 'nag') {
      this.alert(TEXT.nagTitle, TEXT.nagBody, { blink: true, since: this.monitor.finishedAt });
    }
    if (ev.type === 'acknowledged') { this.curProfile = []; this.curProgram = null; this.curSpin = null; }
    this.saveWash();
    if (ev.type === 'finished') this.postStatus({ dur: ev.wash.durationMin, kr: ev.wash.cost.total, program: ev.wash.program || ev.wash.guess || undefined });
    else if (ev.type !== 'nag') this.postStatus();
    this.emitState();
    this.emit('wash', ev);
  }

  // since: når vasken startet. Brukes til å se om noen andre alt har sendt dette varselet.
  async alert(title, body, { blink, since, check }) {
    const s = this.settings;
    const jobs = [];
    if (s.pc) {
      try { this.notifyPc(title, body); } catch (_) { /* ignorer */ }
    }
    // Har vi mistet kontakten et øyeblikk, kan pluggen likevel være i full gang. Spør den før vi sender selv.
    const plugHandles = s.plugAlerts && (this.scriptStatus === 'ok' || (await this.plugStatus()).ok);
    if (plugHandles && check) this.checkPlugSent(title, body, since);
    if (s.phone && s.ntfyTopic && !plugHandles) {
      jobs.push(this.phoneOnce(title, body, since).catch((e) => { this.lastError = 'Varsel til telefonen feilet'; this.emit('log', e.message); }));
    }
    if (blink && s.hue && s.hueKey && !plugHandles) {
      jobs.push(dev.hueBlink(s.hueIp, s.hueKey, s.hueRoom).then(() => { this.hueStatus = 'ok'; }).catch((e) => { this.hueStatus = 'error'; this.emit('log', e.message); }));
    }
    await Promise.all(jobs);
    this.emitState();
  }

  // En PC som er koblet til en Pi, lar Pi-en få prøve først
  headStart() { return this.role === 'pc' && (this.settings.piKey || (this.link && this.link.near)) ? 60000 : 0; }

  // Sender til telefonen, men bare hvis varselet ikke alt er kommet fra pluggen, Pi-en eller PC-en
  async phoneOnce(title, body, since) {
    const s = this.settings;
    if (this.headStart()) await new Promise((r) => this.timers.setTimeout(r, this.headStart()));
    if (since && await dev.alertSince(s.ntfyServer, s.ntfyTopic, title, since).catch(() => false)) return;
    await dev.sendPhone(s.ntfyServer, s.ntfyTopic, title, body);
  }

  // Sikring: to minutter etter ferdig sjekker vi at pluggen fikk sendt til telefonen.
  // Hvis ikke, sender vi varselet selv.
  checkPlugSent(title, body, since) {
    const s = this.settings;
    if (!(s.phone && s.ntfyTopic)) return;
    this.timers.setTimeout(async () => {
      const r = await this.plugStatus();
      const p = r.ok && r.status && r.status.phone;
      const sentRecently = p && p.ok && (r.status.up - p.at) < Math.max(600, (this.now() - since) / 1000);
      if (!sentRecently) {
        this.phoneOnce(title, body, since).catch((e) => this.emit('log', e.message));
      }
    }, 120000);
  }

  acknowledge() {
    if (this.follower) return this.link.command('/api/ack');
    this.monitor.acknowledge();
    const s = this.settings;
    if (s.plugAlerts && s._scriptId !== undefined) dev.scriptEval(s.shellyIp, s._scriptId, 'ack()').catch(() => {});
  }

  // ---- Samarbeid mellom Pi og PC ----
  sharedSettings() {
    const out = { _sharedAt: this.settings._sharedAt || 0 };
    for (const k of [...SHARED_KEYS, ...SHARED_INTERNAL]) if (this.settings[k] !== undefined) out[k] = this.settings[k];
    return out;
  }

  // Tar imot felles innstillinger fra den andre maskinen. Den som ble endret sist, vinner.
  adoptSettings(o, { force = false } = {}) {
    if (!o || typeof o !== 'object') return false;
    const s = this.settings;
    if (!force && (o._sharedAt || 0) < (s._sharedAt || 0)) return false;
    let changed = false;
    for (const k of SHARED_KEYS) {
      if (o[k] === undefined || typeof o[k] !== typeof DEFAULTS[k] || o[k] === s[k]) continue;
      s[k] = o[k]; changed = true;
    }
    for (const k of SHARED_INTERNAL) {
      if (o[k] === undefined || JSON.stringify(o[k]) === JSON.stringify(s[k])) continue;
      s[k] = o[k]; changed = true;
    }
    if (s._sharedAt !== (o._sharedAt || 0)) { s._sharedAt = o._sharedAt || 0; changed = true; }
    if (!s.hueKey) this.hueStatus = 'notpaired';
    else if (this.hueStatus === 'notpaired') this.hueStatus = 'unknown'; // nøkkelen kom fra pluggen eller den andre maskinen
    if (changed) { this.monitor.settings = s; this.saveSettings(); }
    return changed;
  }

  // Slår sammen to historikker. Samme vask målt av begge blir til én.
  mergeHistory(list) {
    if (!Array.isArray(list)) return false;
    let changed = false;
    for (const w of list) {
      if (!w || !Number.isFinite(w.startedAt) || !Number.isFinite(w.finishedAt) || !Number.isFinite(w.durationMin) || !Number.isFinite(w.energyWh)) continue;
      const i = this.history.findIndex((x) => overlaps(x, w));
      if (i < 0) { this.history.push(w); changed = true; continue; }
      const mine = this.history[i];
      if (mine.uncertain && !w.uncertain) { this.history[i] = { ...w, program: w.program || mine.program || null, spin: w.spin || mine.spin || null }; changed = true; }
      else if (!mine.program && w.program) { mine.program = w.program; mine.spin = w.spin || null; changed = true; }
    }
    if (changed) {
      this.history.sort((a, b) => b.finishedAt - a.finishedAt);
      this.history = this.history.slice(0, 2000);
      this.saveHistory();
    }
    return changed;
  }

  // Pi uten PC: hent oppsettet fra programmet som alt ligger på pluggen
  async findOnPlug() {
    return readConfig(await dev.readScript(this.settings.shellyIp, SCRIPT_NAME));
  }
  async importFromPlug() {
    const c = await this.findOnPlug();
    if (!c) throw new Error('Fant ikke noe oppsett på pluggen');
    if (c.hueKey && c._hueLights.length) {
      // Pluggen kjenner lampene, men ikke rommet. Finn rommet som har de samme lampene.
      try {
        const has = async (room) => (await dev.hueLights(c.hueIp, c.hueKey, room)).map((l) => l.id);
        const same = (ids) => ids.length === c._hueLights.length && ids.every((id) => c._hueLights.includes(id));
        let found = null;
        for (const r of await dev.hueRooms(c.hueIp, c.hueKey)) if (same(await has(r.id))) { found = r.id; break; }
        if (found === null && !same(await has(''))) throw new Error('ukjent rom');
        c.hueRoom = found || '';
      } catch (e) {
        if (e.message !== 'ukjent rom') throw new Error('Får ikke kontakt med Hue-broen, så jeg vet ikke hvilke lamper som skal blinke. Prøv igjen.');
        c.hue = false; // heller ingen blink enn feil lamper
        c.note = 'Fant ikke rommet lampene står i. Velg lys under tannhjulet, og slå på Hue.';
      }
    }
    const note = c.note; delete c.note;
    this.adoptSettings({ ...c, _sharedAt: this.now() }, { force: true });
    return note || '';
  }

  washSnapshot() {
    return { ...this.monitor.snapshot(), profile: this.curProfile, program: this.curProgram, spin: this.curSpin, uncertain: this.uncertain, seenAt: this.seenAt };
  }

  // Setter vasken til det den andre maskinen har sett, uten å utløse varsler
  adoptWash(w) {
    const old = this.monitor;
    const m = new WashMonitor(this.settings);
    for (const k of Object.keys(m.snapshot())) if (w[k] !== undefined) m[k] = w[k];
    m.online = old.online;
    old.removeAllListeners();
    this.monitor = m;
    this.listen();
    this.curProfile = Array.isArray(w.profile) ? w.profile : [];
    this.curProgram = w.program || null;
    this.curSpin = w.spin || null;
    this.uncertain = !!w.uncertain;
    this.seenAt = w.seenAt || null;
  }

  // Pi: PC-en har passet på mens Pi-en var borte, og leverer fra seg det den har sett
  takeOver({ wash, history }) {
    const own = wash && wash.startedAt && this.history.some((w) => sameWash(w.startedAt, wash.startedAt));
    this.mergeHistory(history);
    const m = this.monitor;
    if (!wash || !['idle', 'running', 'done'].includes(wash.state)) return;
    const mineEnded = m.state === 'running' && this.history.some((w) => sameWash(w.startedAt, m.startedAt));
    const acked = m.state === 'done' && wash.state === 'idle' && Array.isArray(history) && history.some((w) => w && sameWash(w.startedAt, m.startedAt));
    let take = false;
    if (mineEnded || acked) take = true;              // vasken Pi-en trodde gikk, er ferdig, eller tøyet er tatt ut
    else if (wash.state === 'idle' || own) take = false; // ingenting nytt, eller Pi-en har alt gjort den ferdig
    else if (m.state === 'idle') take = true;
    else if (m.state === 'running' && wash.state === 'running') take = wash.startedAt < m.startedAt - 60000 || (sameWash(wash.startedAt, m.startedAt) && wash.energyWh > m.energyWh);
    if (!take) return;
    this.adoptWash(wash);
    this.saveWash();
    this.postStatus();
    this.emitState();
  }

  // Alt PC-en trenger for å vise det samme som Pi-en
  syncState(since = 0, rev = '') {
    return {
      now: this.now(), online: this.monitor.online, power: this.power, wash: this.washSnapshot(),
      hueStatus: this.hueStatus, scriptStatus: this.scriptStatus, lastError: this.lastError,
      settings: this.sharedSettings(), historyRev: this.historyRev,
      history: rev === this.historyRev ? undefined : this.history,
      samples: this.samples.filter((x) => x.t > since),
    };
  }

  // PC: vis det Pi-en har sett. Windows-varselet kommer herfra, for det kan bare PC-en gi.
  adoptState(r, fresh) {
    const before = { state: this.monitor.state, startedAt: this.monitor.startedAt, nags: this.monitor.nagCount };
    this.adoptSettings(r.settings);
    if (Array.isArray(r.history)) { this.history = r.history; this.saveHistory(); }
    this.adoptWash(r.wash);
    this.monitor.online = !!r.online;
    this.power = r.power; this.hueStatus = r.hueStatus; this.scriptStatus = r.scriptStatus; this.lastError = r.lastError;
    if (fresh) this.samples = [];
    this.samples.push(...(r.samples || []));
    const cutoff = this.now() - 3 * 3600 * 1000;
    while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift();
    const m = this.monitor;
    if (m.state !== before.state || m.startedAt !== before.startedAt || this.now() - (this.savedAt || 0) > 60000) { this.savedAt = this.now(); this.saveWash(); }
    if (this.settings.pc && m.state === 'done') {
      const wasSame = sameWash(before.startedAt, m.startedAt);
      const justDone = before.state === 'running' && wasSame && this.now() - m.finishedAt < 30 * 60000;
      const nagged = before.state === 'done' && wasSame && m.nagCount > before.nags;
      try {
        if (justDone) this.notifyPc(TEXT.doneTitle, TEXT.doneBody);
        else if (nagged) this.notifyPc(TEXT.nagTitle, TEXT.nagBody);
      } catch (_) { /* ignorer */ }
    }
    this.emitState();
  }

  // ---- Hue oppsett ----
  async pairHue(timeoutMs = 30000) {
    const until = this.now() + timeoutMs;
    for (;;) {
      try {
        const key = await dev.huePair(this.settings.hueIp);
        this.hueStatus = 'ok';
        this.updateSettings({ hueKey: key });
        return { ok: true };
      } catch (e) {
        if (e.code !== 'link') { this.hueStatus = 'error'; this.emitState(); return { ok: false, error: e.message }; }
        if (this.now() > until) return { ok: false, error: 'Fikk ikke trykk på knappen i tide. Prøv igjen.' };
        await dev.sleep(2000);
      }
    }
  }
  async hueRooms() {
    try { return { ok: true, rooms: await dev.hueRooms(this.settings.hueIp, this.settings.hueKey) }; }
    catch (e) { return { ok: false, error: e.message }; }
  }
  async testBlink() {
    try { await dev.hueBlink(this.settings.hueIp, this.settings.hueKey, this.settings.hueRoom); this.hueStatus = 'ok'; this.emitState(); return { ok: true }; }
    catch (e) { this.hueStatus = 'error'; this.emitState(); return { ok: false, error: e.message }; }
  }
  async testPhone() {
    try { await dev.sendPhone(this.settings.ntfyServer, this.settings.ntfyTopic, 'Test fra Vask', TEXT.doneBody); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  }

  // Graf: siste 2 timer, høyeste verdi per 30 sek så toppene synes
  graph() {
    const t = this.now();
    const from = t - 2 * 3600 * 1000;
    const bucket = 30000;
    const n = 240;
    const out = new Array(n).fill(null);
    for (const s of this.samples) {
      if (s.t < from) continue;
      const i = Math.min(n - 1, Math.floor((s.t - from) / bucket));
      out[i] = out[i] === null ? s.p : Math.max(out[i], s.p);
    }
    return out;
  }

  costOf(w) { return w.cost || washCost(w, this.settings); }

  // Litt morsom statistikk: denne måneden, totalt og snitt per vask
  stats() {
    const add = (list) => {
      const z = { count: list.length, kwh: 0, min: 0, kr: 0, power: 0, grid: 0, water: 0, soap: 0, liters: 0 };
      for (const w of list) {
        const c = this.costOf(w);
        z.kwh += w.energyWh / 1000; z.min += w.durationMin; z.kr += c.total;
        z.power += c.power; z.grid += c.grid; z.water += c.water; z.soap += c.soap; z.liters += c.liters;
      }
      return z;
    };
    const d = new Date(this.now());
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const all = add(this.history);
    const month = add(this.history.filter((w) => w.finishedAt >= monthStart));
    const n = all.count || 1;
    const avg = all.count ? { kwh: all.kwh / n, kr: all.kr / n, min: all.min / n, power: all.power / n, grid: all.grid / n, water: all.water / n, soap: all.soap / n, liters: all.liters / n } : null;
    const since = this.history.length ? this.history[this.history.length - 1].finishedAt : null;
    return { month, all, avg, since, tariff: this.settings.autoPrices === false ? null : tariffAt(this.now()) };
  }

  getState() {
    const m = this.monitor;
    return {
      state: m.state,
      online: m.online,
      power: this.power,
      startedAt: m.startedAt,
      finishedAt: m.finishedAt,
      energyWh: Math.round(m.energyWh),
      nagCount: m.nagCount,
      hueStatus: this.hueStatus,
      scriptStatus: this.scriptStatus,
      lastError: this.lastError,
      graph: this.graph(),
      history: this.history.slice(0, 6).map((w) => ({ ...w, cost: this.costOf(w) })),
      stats: this.stats(),
      estimate: this.estimateNow(),
      program: this.curProgram,
      spin: this.curSpin || '1400',
      spins: SPINS,
      lastProgram: this.history.length ? (this.history[0].program || this.history[0].guess || null) : null,
      programs: { common: COMMON.map((p) => p[0]), other: OTHER.map((p) => p[0]) },
      settings: this.settings,
      phoneLink: this.phoneLink(),
      pi: this.link ? this.link.status() : null,
      now: this.now(),
    };
  }
  emitState() { this.emit('state', this.getState()); }
}

module.exports = { Core, DEFAULTS, SHARED_KEYS, formatDuration, randomTopic };
