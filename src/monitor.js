'use strict';
// Tilstandsmaskin for vaskemaskinen. Ren logikk uten nettverk, så den kan testes.
// Tilstander: 'idle' (ingen vask), 'running' (vasken går), 'done' (ferdig, klær i maskinen)

const EventEmitter = require('events');

class WashMonitor extends EventEmitter {
  constructor(settings, saved) {
    super();
    this.settings = settings; // { startW, startSec, doneW, doneMin, nagMin, maxNags }
    this.state = 'idle';
    this.startedAt = null;
    this.finishedAt = null;
    this.energyWh = 0;
    this.nightWh = 0; // energi brukt kl. 22–06 (billigere nettleie)
    this.lowSince = null;
    this.highSince = null;
    this.lastSample = null;
    this.nagCount = 0;
    this.lastAlertAt = null;
    this.online = false;
    if (saved && saved.state && saved.state !== 'idle') {
      // Gjenoppta etter omstart, men bare om vasken er fersk (under 6 timer)
      const age = Date.now() - (saved.startedAt || 0);
      if (age < 6 * 3600 * 1000) {
        this.state = saved.state;
        this.startedAt = saved.startedAt;
        this.finishedAt = saved.finishedAt || null;
        this.energyWh = saved.energyWh || 0;
        this.nightWh = saved.nightWh || 0;
        this.nagCount = saved.nagCount || 0;
        this.lastAlertAt = saved.lastAlertAt || null;
      }
    }
  }

  snapshot() {
    return {
      state: this.state,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      energyWh: this.energyWh,
      nightWh: this.nightWh,
      nagCount: this.nagCount,
      lastAlertAt: this.lastAlertAt,
    };
  }

  // Kalles for hver måling. power = watt, eller null hvis pluggen ikke svarte.
  sample(power, now = Date.now()) {
    const s = this.settings;
    if (power === null || power === undefined || Number.isNaN(power)) {
      if (this.online) { this.online = false; this.emit('online', false); }
      this.lastSample = null; // ikke tell tid uten målinger
      this.checkNag(now);
      return;
    }
    if (!this.online) { this.online = true; this.emit('online', true); }

    // Energi: watt ganger tid siden forrige måling (maks 60 sek for å unngå hull)
    if (this.lastSample && this.state === 'running') {
      const dt = Math.min(now - this.lastSample.t, 60000) / 3600000;
      const wh = ((power + this.lastSample.p) / 2) * dt;
      this.energyWh += wh;
      const h = new Date(now).getHours();
      if (h >= 22 || h < 6) this.nightWh += wh;
    }
    this.lastSample = { t: now, p: power };

    if (this.state === 'idle' || this.state === 'done') {
      if (power >= s.startW) {
        if (!this.highSince) this.highSince = now;
        if (now - this.highSince >= s.startSec * 1000) this.start(this.highSince);
      } else {
        this.highSince = null;
      }
    } else if (this.state === 'running') {
      if (power < s.doneW) {
        if (!this.lowSince) this.lowSince = now;
        if (now - this.lowSince >= s.doneMin * 60000) this.finish(this.lowSince, now);
      } else {
        this.lowSince = null;
      }
    }
    // Maskinen skrudd av etter vasken (fra standby til 0 W): tøyet er tatt ut
    if (this.state === 'done') {
      if (power >= 0.8) { this.sawOn = true; this.offSince = null; }
      else if (this.sawOn && power < 0.3) {
        if (!this.offSince) this.offSince = now;
        if (now - this.offSince >= 15000) { this.acknowledge('off'); return; }
      } else this.offSince = null;
    }
    this.checkNag(now);
  }

  start(at) {
    const wasDone = this.state === 'done';
    this.state = 'running';
    this.startedAt = at;
    this.finishedAt = null;
    this.energyWh = 0;
    this.nightWh = 0;
    this.lowSince = null;
    this.highSince = null;
    this.nagCount = 0;
    this.lastAlertAt = null;
    this.emit('change', { type: 'started', wasDone });
  }

  finish(endedAt, now) {
    this.state = 'done';
    this.finishedAt = endedAt;
    this.lowSince = null;
    this.lastAlertAt = now;
    this.sawOn = false;
    this.offSince = null;
    const wash = {
      startedAt: this.startedAt,
      finishedAt: endedAt,
      durationMin: Math.round((endedAt - this.startedAt) / 60000),
      energyWh: Math.round(this.energyWh),
      nightWh: Math.round(this.nightWh),
    };
    this.emit('change', { type: 'finished', wash });
  }

  // Klærne er tatt ut
  acknowledge(how) {
    if (this.state !== 'done') return;
    this.state = 'idle';
    this.startedAt = null;
    this.finishedAt = null;
    this.nagCount = 0;
    this.lastAlertAt = null;
    this.emit('change', { type: 'acknowledged', how: how || 'manual' });
  }

  checkNag(now) {
    const s = this.settings;
    if (this.state !== 'done' || !s.nag || !this.lastAlertAt) return;
    if (this.nagCount >= s.maxNags) return;
    if (now - this.lastAlertAt >= s.nagMin * 60000) {
      this.nagCount += 1;
      this.lastAlertAt = now;
      this.emit('change', { type: 'nag', count: this.nagCount, minutesSince: Math.round((now - this.finishedAt) / 60000) });
    }
  }
}

module.exports = { WashMonitor };
