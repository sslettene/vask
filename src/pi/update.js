'use strict';
// Holder Vask på Pi-en oppdatert fra samme fil som PC-appen (update/latest.json på GitHub).
// Pakken er den samme app.asar som PC-en bruker. Vi pakker bare ut src/ og package.json.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MANIFEST_URL = 'https://raw.githubusercontent.com/sslettene/vask/main/update/latest.json';

function newer(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}

// asar er en enkel pakke: en liste over filer først, og så innholdet etter hverandre
function readAsar(buf) {
  const base = 8 + buf.readUInt32LE(4);
  const header = JSON.parse(buf.toString('utf8', 16, 16 + buf.readUInt32LE(12)));
  const out = {};
  const walk = (node, prefix) => {
    for (const [name, f] of Object.entries(node.files)) {
      if (name === '..' || name === '.' || /[\\/]/.test(name)) throw new Error('Ugyldig filnavn i pakken');
      const p = prefix ? `${prefix}/${name}` : name;
      if (f.files) walk(f, p);
      else if (f.offset !== undefined) out[p] = buf.subarray(base + Number(f.offset), base + Number(f.offset) + f.size);
    }
  };
  walk(header, '');
  return out;
}

class PiUpdater {
  constructor({ appDir, version, idle, restart, log = console.log, manifestUrl = MANIFEST_URL }) {
    Object.assign(this, { appDir, version, idle, restart, log, manifestUrl, ready: false, error: null, checkedAt: null });
  }
  file() { return path.join(this.appDir, 'current.json'); }
  read() { return JSON.parse(fs.readFileSync(this.file(), 'utf8')); }
  write(c) { fs.writeFileSync(this.file() + '.tmp', JSON.stringify(c)); fs.renameSync(this.file() + '.tmp', this.file()); }

  start() {
    if (!this.appDir) return; // kjøres rett fra koden, uten oppdatering
    setTimeout(() => this.markOk(), 60 * 1000);
    setTimeout(() => this.check(), 90 * 1000);
    setInterval(() => this.check(), 6 * 3600 * 1000);
    setInterval(() => this.apply(), 60 * 1000);
  }

  // Har gått i ett minutt uten å stoppe: versjonen er god
  markOk() {
    const c = this.read();
    if (c.ok) return;
    this.write({ ...c, ok: true, tries: 0 });
    for (const d of fs.readdirSync(this.appDir)) {
      if (/^\d+\.\d+\.\d+$/.test(d) && d !== c.version && d !== c.prev) fs.rmSync(path.join(this.appDir, d), { recursive: true, force: true });
    }
  }

  async check() {
    if (this.ready || !this.appDir) return;
    try {
      this.error = null;
      const m = await (await this.get(`${this.manifestUrl}?t=${Date.now()}`)).json();
      this.checkedAt = Date.now();
      if (!/^\d+\.\d+\.\d+$/.test(m.version) || !newer(m.version, this.version) || (this.read().bad || []).includes(m.version)) return;
      const buf = Buffer.from(await (await this.get(m.asarUrl)).arrayBuffer());
      if (crypto.createHash('sha256').update(buf).digest('hex') !== m.sha256) throw new Error('Filen ble ikke lastet ned riktig');
      this.unpack(buf, m.version);
      this.ready = m.version;
      this.log(`Versjon ${m.version} er klar, og tas i bruk når ingen vask går`); // se apply(), hvert minutt
    } catch (e) { this.error = e.message; this.log('Oppdatering: ' + e.message); }
  }
  async get(url) {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`GitHub svarte ${r.status}`);
    return r;
  }

  unpack(buf, version) {
    const files = readAsar(buf);
    if (!files['src/server.js'] || !files['package.json']) throw new Error('Pakken mangler Pi-delen');
    const tmp = path.join(this.appDir, `ny-${version}`), dir = path.join(this.appDir, version);
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [name, data] of Object.entries(files)) {
      if (name !== 'package.json' && !name.startsWith('src/')) continue;
      fs.mkdirSync(path.dirname(path.join(tmp, name)), { recursive: true });
      fs.writeFileSync(path.join(tmp, name), data);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  }

  apply() {
    if (!this.ready || !this.idle()) return;
    const c = this.read();
    this.write({ version: this.ready, prev: this.version, ok: false, tries: 0, bad: c.bad || [] });
    this.log(`Starter på nytt med versjon ${this.ready}`);
    this.restart(); // systemd starter oss igjen
  }
}

module.exports = { PiUpdater, readAsar, newer };
