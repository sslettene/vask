'use strict';
// Hjernen i appen: leser pluggen, holder styr på vasken og sender varsler.
// Ingen Electron her, så den kan testes for seg selv.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { WashMonitor } = require('./monitor');
const dev = require('./devices');
const { buildScript, scriptHash, SCRIPT_NAME, TEXT } = require('./plugscript');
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
};

// Endringer i disse gjør at programmet på pluggen må oppdateres
const SCRIPT_KEYS = ['plugAlerts', 'ntfyServer', 'ntfyTopic', 'phone', 'hue', 'hueIp', 'hueKey', 'hueRoom', 'startW', 'startSec', 'doneW', 'doneMin', 'nag', 'nagMin', 'maxNags', 'shellyIp'];

function formatDuration(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return `${h} t ${String(m).padStart(2, '0')} min`;
}

class Core extends EventEmitter {
  constructor(dataDir, { notifyPc = () => {}, now = () => Date.now(), timers = { setTimeout, clearTimeout } } = {}) {
    super();
    this.dataDir = dataDir;
    this.notifyPc = notifyPc;
    this.now = now;
    this.timers = timers;
    fs.mkdirSync(dataDir, { recursive: true });
    this.settings = { ...DEFAULTS, ...this.readJson('settings.json', {}) };
    if (!this.settings.ntfyTopic) { this.settings.ntfyTopic = randomTopic(); this.saveSettings(); }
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
    this.monitor.on('change', (ev) => this.onChange(ev));
    this.monitor.on('online', () => this.emitState());
    this.pollTimer = null;
    this.stopped = true;
    this.scriptStatus = this.settings.plugAlerts ? 'unknown' : 'off';
    this.syncing = null;
    this.syncTimer = null;
    this.polls = 0;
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
    this.saveSettings();
    if (Object.keys(patch || {}).some((k) => SCRIPT_KEYS.includes(k))) this.scheduleSync();
    this.emitState();
  }

  scheduleSync(ms = 1500) {
    if (this.syncTimer) this.timers.clearTimeout(this.syncTimer);
    this.syncTimer = this.timers.setTimeout(() => { this.syncTimer = null; this.syncScript(); }, ms);
  }

  // Sørger for at programmet på pluggen er installert, oppdatert og kjører
  async syncScript(force = false) {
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
        let hueLights = [], hueNums = [], hueV1 = false;
        if (s.hue && s.hueKey) {
          try {
            const lights = await dev.hueLights(s.hueIp, s.hueKey, s.hueRoom);
            hueLights = lights.map((l) => l.id);
            hueNums = lights.map(dev.v1Number).filter(Boolean);
            hueV1 = hueNums.length === lights.length && await dev.hueV1Works(s.hueIp, s.hueKey);
          } catch (_) { hueLights = s._hueLights || []; hueNums = s._hueNums || []; hueV1 = !!s._hueV1; }
        }
        const code = buildScript({ ...s, hueLights, hueNums, hueV1 });
        const hash = scriptHash(code);
        const cur = await dev.scriptRunning(s.shellyIp, SCRIPT_NAME);
        if (force || !cur || !cur.running || s._scriptHash !== hash) {
          const id = await dev.installScript(s.shellyIp, SCRIPT_NAME, code);
          s._scriptId = id; s._scriptHash = hash; s._hueLights = hueLights; s._hueNums = hueNums; s._hueV1 = hueV1;
          this.saveSettings();
        } else {
          s._scriptId = cur.id;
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
    this.poll();
  }
  stop() {
    this.stopped = true;
    if (this.pollTimer) this.timers.clearTimeout(this.pollTimer);
  }

  async poll() {
    if (this.stopped) return;
    let p = null;
    try {
      p = await dev.readShellyPower(this.settings.shellyIp);
      p = Math.max(0, Math.round(p * 10) / 10);
      this.lastError = null;
    } catch (e) {
      this.lastError = 'Får ikke kontakt med pluggen';
    }
    this.tick(p);
    if (p !== null && this.settings.plugAlerts && (this.polls % 120 === 0 || this.scriptStatus !== 'ok') && !this.syncing && !this.syncTimer) {
      this.syncScript();
    }
    this.polls++;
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
    this.monitor.sample(p, t);
    const m = this.monitor;
    if (m.state === 'running' && (!this.lastStatusAt || t - this.lastStatusAt >= 5 * 60000)) this.postStatus();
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

  postStatus(extra = {}) {
    const s = this.settings;
    if (!s.ntfyTopic) return;
    const m = this.monitor;
    const est = this.estimateNow();
    const body = { src: 'pc', state: m.state, startedAt: m.startedAt || undefined, finishedAt: m.finishedAt || undefined,
      program: this.curProgram || (est && est.program) || undefined, spin: this.curSpin || undefined,
      estTotal: est ? est.totalMin : undefined, guessed: est ? est.basis === 'gjettet' : undefined,
      power: m.state === 'running' && this.power !== null ? Math.round(this.power) : undefined, ...extra };
    this.lastStatusAt = this.now();
    dev.sendStatus(s.ntfyServer, s.ntfyTopic, body).catch((e) => this.emit('log', 'Status: ' + e.message));
  }

  saveWash() {
    this.writeJson('wash.json', { ...this.monitor.snapshot(), profile: this.curProfile, program: this.curProgram, spin: this.curSpin });
  }

  // Velg eller rett programmet for vasken som går, eller for vasken som nettopp ble ferdig
  setProgram(name, spin) {
    const prog = name || null;
    const sp = spin && spin !== '1400' ? spin : null;
    const st = this.monitor.state;
    if (st === 'running') { this.curProgram = prog; this.curSpin = sp; this.saveWash(); }
    else if (this.history.length && (st === 'done' || this.now() - this.history[0].finishedAt < 6 * 3600 * 1000)) {
      this.curProgram = prog;
      this.curSpin = sp;
      this.history[0].program = prog;
      this.history[0].spin = sp;
      this.writeJson('history.json', this.history);
      if (st === 'done') this.saveWash();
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
    if (ev.type === 'started') { this.curProfile = []; this.curProgram = null; this.curSpin = null; }
    if (ev.type === 'finished') {
      ev.wash.cost = washCost(ev.wash, this.settings); // lagres, så nye priser ikke endrer gamle vasker
      ev.wash.profile = this.curProfile.slice();
      const guessed = estimate({ profile: ev.wash.profile, elapsedMin: ev.wash.durationMin, program: null, history: this.history });
      ev.wash.program = this.curProgram || null;            // det dere har valgt
      ev.wash.spin = this.curSpin || null;                   // null betyr 1400
      ev.wash.guess = guessed ? guessed.program : null;     // det appen trodde
      this.history.unshift(ev.wash);
      this.history = this.history.slice(0, 2000);
      this.writeJson('history.json', this.history);
      this.alert(TEXT.doneTitle, TEXT.doneBody, { blink: true });
      this.checkPlugSent(TEXT.doneTitle, TEXT.doneBody);
    } else if (ev.type === 'nag') {
      this.alert(TEXT.nagTitle, TEXT.nagBody, { blink: true });
    }
    if (ev.type === 'acknowledged') { this.curProfile = []; this.curProgram = null; this.curSpin = null; }
    this.saveWash();
    if (ev.type === 'finished') this.postStatus({ dur: ev.wash.durationMin, kr: ev.wash.cost.total, program: ev.wash.program || ev.wash.guess || undefined });
    else if (ev.type !== 'nag') this.postStatus();
    this.emitState();
    this.emit('wash', ev);
  }

  async alert(title, body, { blink }) {
    const s = this.settings;
    const jobs = [];
    const plugHandles = s.plugAlerts && this.scriptStatus === 'ok';
    if (s.pc) {
      try { this.notifyPc(title, body); } catch (_) { /* ignorer */ }
    }
    if (s.phone && s.ntfyTopic && !plugHandles) {
      jobs.push(dev.sendPhone(s.ntfyServer, s.ntfyTopic, title, body).catch((e) => { this.lastError = 'Varsel til telefonen feilet'; this.emit('log', e.message); }));
    }
    if (blink && s.hue && s.hueKey && !plugHandles) {
      jobs.push(dev.hueBlink(s.hueIp, s.hueKey, s.hueRoom).then(() => { this.hueStatus = 'ok'; }).catch((e) => { this.hueStatus = 'error'; this.emit('log', e.message); }));
    }
    await Promise.all(jobs);
    this.emitState();
  }

  // Sikring: to minutter etter ferdig sjekker PC-en at pluggen fikk sendt til telefonen.
  // Hvis ikke, sender PC-en varselet selv.
  checkPlugSent(title, body) {
    const s = this.settings;
    if (!(s.plugAlerts && this.scriptStatus === 'ok' && s.phone && s.ntfyTopic)) return;
    this.timers.setTimeout(async () => {
      const r = await this.plugStatus();
      const p = r.ok && r.status && r.status.phone;
      const sentRecently = p && p.ok && (r.status.up - p.at) < 600;
      if (!sentRecently) {
        dev.sendPhone(s.ntfyServer, s.ntfyTopic, title, body).catch((e) => this.emit('log', e.message));
      }
    }, 120000);
  }

  acknowledge() {
    this.monitor.acknowledge();
    const s = this.settings;
    if (s.plugAlerts && s._scriptId !== undefined) dev.scriptEval(s.shellyIp, s._scriptId, 'ack()').catch(() => {});
  }

  // ---- Hue oppsett ----
  async pairHue(timeoutMs = 30000) {
    const until = this.now() + timeoutMs;
    for (;;) {
      try {
        const key = await dev.huePair(this.settings.hueIp);
        this.settings.hueKey = key;
        this.hueStatus = 'ok';
        this.saveSettings();
        this.scheduleSync(200);
        this.emitState();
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
      now: this.now(),
    };
  }
  emitState() { this.emit('state', this.getState()); }
}

module.exports = { Core, DEFAULTS, formatDuration, randomTopic };
