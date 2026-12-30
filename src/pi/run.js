'use strict';
// Starter Vask på Pi-en. Klarer ikke en ny versjon å holde seg i gang, går den tilbake til den forrige.
// Denne filen ligger fast på Pi-en og byttes ikke ved oppdatering.

const fs = require('fs');
const path = require('path');

function choose(appDir) {
  const file = path.join(appDir, 'current.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!c.ok) {
    if (c.tries >= 3 && c.prev) {
      console.log(`Versjon ${c.version} vil ikke starte. Går tilbake til ${c.prev}.`);
      c.bad = [...(c.bad || []), c.version];
      Object.assign(c, { version: c.prev, prev: null, ok: true, tries: 0 });
    } else c.tries = (c.tries || 0) + 1;
    fs.writeFileSync(file + '.tmp', JSON.stringify(c));
    fs.renameSync(file + '.tmp', file);
  }
  return path.join(appDir, c.version);
}

module.exports = { choose };
if (require.main === module) {
  process.env.VASK_APP = process.env.VASK_APP || '/var/lib/vask/app';
  require(path.join(choose(process.env.VASK_APP), 'src', 'server.js')).main().catch((e) => { console.error(e); process.exit(1); });
}
