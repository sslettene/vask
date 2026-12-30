'use strict';
// Kunngjør et lett navn på hjemmenettet, som vaskemaskin.local, så ingen må huske adressen til Pi-en.
// Bruker avahi-publish, som følger med Raspberry Pi OS. Får Pi-en ny adresse, følger navnet med.

const { spawn } = require('child_process');

class HomeName {
  constructor({ name, log = console.log, command = 'avahi-publish' }) {
    Object.assign(this, { name, log, command, ip: null, child: null, told: false });
  }

  // Kalles jevnlig med adressen Pi-en har nå
  update(ip) {
    if (this.child && this.ip === ip) return;
    this.stop();
    this.ip = ip;
    const c = spawn(this.command, ['-a', '-R', this.name, ip], { stdio: 'ignore' });
    this.child = c;
    const gone = (why) => {
      if (this.child !== c) return; // stoppet av oss selv
      this.child = null; // prøves igjen neste gang
      if (!this.told) this.log(`Fikk ikke satt navnet ${this.name} (${why}). Adressen virker fortsatt.`);
      this.told = true;
    };
    c.on('error', (e) => gone(e.code || e.message));
    c.on('exit', (code) => gone(`avsluttet med ${code}`));
  }

  stop() { const c = this.child; this.child = null; if (c) c.kill(); }
}

module.exports = { HomeName };
