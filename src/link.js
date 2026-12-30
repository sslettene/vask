'use strict';
// PC-ens kobling til Raspberry Pi-en. Når Pi-en svarer, gjør den jobben, og PC-en viser bare fram.
// Når Pi-en har vært borte en liten stund, tar PC-en over selv.

const crypto = require('crypto');
const dev = require('./devices');

const NOTE_KEY = 'vask-pi';   // notatet på pluggen der Pi-en skriver adressen sin
const GRACE_MS = 45000;       // så lenge venter PC-en før den tar over
const FIND_MS = 30000;        // så ofte ser den etter ny adresse når Pi-en er borte

const proof = (key, nonce) => crypto.createHmac('sha256', key).update(`vask:${nonce}`).digest('hex');
const isAddress = (u) => /^http:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(u || '');

// Folk skriver gjerne bare 192.168.87.50 eller rasberrybot.local
function cleanAddress(text) {
  let u = String(text || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^http:\/\//i.test(u)) u = `http://${u}`;
  if (!/:\d+$/.test(u)) u += ':8787';
  return isAddress(u) ? u : '';
}

class PiLink {
  constructor(core) {
    this.core = core;
    core.link = this;
    this.ok = false;
    this.version = null;
    this.lastOk = 0;
    this.lastRun = 0;
    this.lastFind = 0;
    this.trusted = null; // adressen som har bevist at den er vår Pi
    this.led = false;    // har PC-en gjort jobben siden sist den snakket med Pi-en?
    this.sentHistory = false;
    this.timer = null;
    this.stopped = true;
    this.syncing = null;
    this.near = null;    // adressen til en Pi som gjør jobben, men som vi ikke er koblet til
    this.nearAt = 0;
  }

  get paired() { return !!(this.core.settings.piKey && this.core.settings.piUrl); }
  status() {
    const s = this.core.settings;
    return { url: s.piUrl, near: this.near, status: !this.paired ? (this.near ? 'nearby' : 'none') : this.ok ? 'ok' : this.core.follower ? 'connecting' : 'down', version: this.version };
  }

  start() {
    this.stopped = false;
    if (this.paired) { this.core.follower = true; this.lastOk = this.core.now(); } // gi Pi-en sjansen først
    this.lastRun = this.core.now();
    this.run();
  }
  stop() { this.stopped = true; if (this.timer) this.core.timers.clearTimeout(this.timer); }

  async run() {
    if (this.stopped) return;
    if (this.paired) await this.sync(); else await this.nearby();
    if (!this.stopped) this.timer = this.core.timers.setTimeout(() => this.run(), this.core.settings.pollSec * 1000);
  }

  // Passer en Pi alt på maskinen, uten at denne PC-en er koblet til den? Da holder PC-en seg unna
  // pluggen og telefonsiden, så de to ikke skriver over hverandre. Sjekkes høyst én gang i minuttet.
  async nearby() {
    if (this.paired) return null;
    const t = this.core.now();
    if (this.nearAt && t - this.nearAt < 60000) return this.near;
    this.nearAt = t;
    const url = await dev.plugNoteGet(this.core.settings.shellyIp, NOTE_KEY);
    let near = null;
    if (isAddress(url)) {
      try { const r = await dev.request(`${url}/api/hello`, { timeout: 4000 }); if (r.json && r.json.app === 'vask' && r.json.ready) near = url; } catch (_) { /* av */ }
    }
    if (near !== this.near) { this.near = near; this.core.scriptStatus = 'unknown'; this.core.emitState(); }
    return near;
  }

  async call(path, { method = 'GET', body } = {}) {
    const s = this.core.settings;
    const r = await dev.request(`${s.piUrl}${path}`, { method, body, headers: { 'x-vask-key': s.piKey }, timeout: 6000 });
    if (r.status !== 200 || !r.json) throw new Error((r.json && r.json.error) || `Pi-en svarte ${r.status}`);
    return r.json;
  }

  // Er dette virkelig vår Pi? Nøkkelen sendes ikke før den andre har vist at den kan den fra før.
  async check(url) {
    const nonce = crypto.randomBytes(12).toString('hex');
    const r = await dev.request(`${url}/api/hello?n=${nonce}`, { timeout: 4000 });
    if (!r.json || r.json.proof !== proof(this.core.settings.piKey, nonce)) throw new Error('Fant en annen maskin på adressen');
    this.version = r.json.version;
    this.trusted = url;
    return r.json;
  }

  // Én runde. Kalles hvert 5. sekund, og rett etter at noe er endret.
  sync() {
    if (!this.syncing) this.syncing = this.syncOnce().finally(() => { this.syncing = null; });
    return this.syncing;
  }

  async syncOnce() {
    const core = this.core;
    const s = core.settings;
    const t = core.now();
    // PC-en har sovet: gi Pi-en noen sekunder før vi tar over
    if (t - this.lastRun > 60000) { this.lastOk = t; core.follower = true; }
    this.lastRun = t;
    try {
      if (!this.ok) {
        // En Pi som ikke når pluggen er til liten hjelp. Da må PC-en måle.
        if (!(await this.check(s.piUrl)).online) throw new Error('Pi-en får ikke kontakt med pluggen');
        // Pi-en er (tilbake) på plass. Lever fra oss det vi har sett i mellomtiden.
        const body = { settings: core.sharedSettings() };
        if (this.led || !this.sentHistory) body.history = core.history;
        if (this.led) body.wash = core.washSnapshot();
        await this.call('/api/handover', { method: 'POST', body });
        this.led = false; this.sentHistory = true;
      }
      const last = this.ok && core.samples.length ? core.samples[core.samples.length - 1].t : 0;
      const r = await this.call(`/api/sync?since=${last}&rev=${encodeURIComponent(this.ok ? this.rev || '' : '')}`);
      if (this.stopped || !this.paired) return;
      if (!r.online) throw new Error('Pi-en får ikke kontakt med pluggen');
      const fresh = !this.ok;
      this.ok = true; this.lastOk = core.now(); this.rev = r.historyRev;
      core.follower = true;
      core.adoptState(r, fresh);
    } catch (e) {
      const was = this.ok;
      this.ok = false;
      if (was) core.emit('log', 'Raspberry Pi: ' + e.message);
      if (this.stopped || !this.paired) return;
      if (core.now() - this.lastOk > GRACE_MS && core.follower) {
        core.follower = false;
        core.scriptStatus = s.plugAlerts ? 'unknown' : 'off';
      }
      if (!core.follower) this.led = true;
      await this.findAgain();
      core.emitState();
    }
  }

  // Ruteren kan ha gitt Pi-en en ny adresse
  async findAgain() {
    const core = this.core;
    if (core.now() - this.lastFind < FIND_MS) return;
    this.lastFind = core.now();
    this.trusted = null;
    const url = await dev.plugNoteGet(core.settings.shellyIp, NOTE_KEY);
    if (!isAddress(url) || url === core.settings.piUrl) return;
    try { await this.check(url); core.settings.piUrl = url; core.saveSettings(); } catch (_) { /* ikke vår */ }
  }

  // Et trykk i appen som skal utføres av Pi-en
  async command(path, body = {}) {
    try {
      const r = await this.call(path, { method: 'POST', body });
      if (this.syncing) await this.syncing; // den som var i gang, kan ha gammelt innhold
      await this.sync();
      return r;
    } catch (e) {
      this.core.lastError = 'Får ikke kontakt med Raspberry Pi-en';
      this.core.emitState();
      return { ok: false, error: e.message };
    }
  }

  pushSettings() {
    if (this.paired && this.ok) return this.command('/api/settings', { settings: this.core.sharedSettings() });
    return null; // sendes når Pi-en er tilbake
  }

  // Første gang: gi Pi-en innstillingene, historikken og en felles nøkkel
  async pair(address) {
    const core = this.core;
    const s = core.settings;
    try {
      let url = cleanAddress(address);
      if (address && !url) return { ok: false, error: 'Adressen ser ikke riktig ut' };
      if (!url) url = await dev.plugNoteGet(s.shellyIp, NOTE_KEY);
      if (!isAddress(url)) return { ok: false, error: 'Fant ingen Raspberry Pi. Er Vask installert og i gang på den?' };
      const hello = await dev.request(`${url}/api/hello`, { timeout: 4000 });
      if (!hello.json || hello.json.app !== 'vask') return { ok: false, error: 'Vask svarer ikke på den adressen' };
      const key = crypto.randomBytes(24).toString('hex');
      const r = await dev.request(`${url}/api/pair`, { method: 'POST', timeout: 15000, body: { key, settings: core.sharedSettings(), history: core.history, wash: core.washSnapshot() } });
      if (r.status !== 200) return { ok: false, error: (r.json && r.json.error) || `Pi-en svarte ${r.status}` };
      if (r.json.settings) core.adoptSettings(r.json.settings, { force: true }); // Pi-en var satt opp fra før, og bestemmer
      this.near = null;
      Object.assign(s, { piUrl: url, piKey: key });
      core.saveSettings();
      this.trusted = null; this.ok = false; this.led = false; this.sentHistory = true;
      this.lastOk = core.now(); core.follower = true;
      if (this.syncing) await this.syncing;
      await this.sync();
      return { ok: true, url };
    } catch (_) { return { ok: false, error: 'Får ikke kontakt med Raspberry Pi-en' }; }
  }

  // Kobler fra. Pi-en fortsetter alene, og PC-en holder seg unna så lenge den er på.
  async unpair() {
    let told = true;
    try { await this.call('/api/unpair', { method: 'POST', body: {} }); } catch (_) { told = false; }
    Object.assign(this.core.settings, { piUrl: '', piKey: '' });
    this.core.saveSettings();
    this.ok = false; this.trusted = null; this.version = null;
    this.core.follower = false; this.nearAt = 0;
    this.core.scriptStatus = this.core.settings.plugAlerts ? 'unknown' : 'off';
    await this.nearby();
    this.core.emitState();
    return { ok: true, told };
  }
}

module.exports = { PiLink, NOTE_KEY, GRACE_MS, proof, cleanAddress, isAddress };
