'use strict';
// Lager en ny versjon av Vask og sender den ut til alle PC-er som har appen.
//
// Bruk:  npm run release -- "Kort beskrivelse av hva som er nytt"
//
// Det skjer:
// 1. Sjekker at versjonsnummeret i package.json er høyere enn det som er ute nå
// 2. Kjører testene
// 3. Bygger appen for Windows
// 4. Legger den nye appkoden i update/ og skriver update/latest.json
// 5. Lagrer og sender alt til GitHub. Appene oppdaterer seg selv innen 6 timer
//    (eller med en gang under tannhjulet → Se etter oppdatering)

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const run = (cmd) => execSync(cmd, { cwd: root, stdio: 'inherit' });
const notes = process.argv.slice(2).join(' ').trim();

function newer(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}

const version = require(path.join(root, 'package.json')).version;
const latestFile = path.join(root, 'update', 'latest.json');
const current = fs.existsSync(latestFile) ? JSON.parse(fs.readFileSync(latestFile, 'utf8')).version : '0.0.0';

if (!notes) {
  console.error('\nSkriv hva som er nytt, for eksempel:\n  npm run release -- "Ny farge på knappene"\n');
  process.exit(1);
}
if (!newer(version, current)) {
  console.error(`\nVersjonen i package.json (${version}) må være høyere enn den som er ute nå (${current}).`);
  console.error('Endre "version" i package.json, for eksempel til neste tall, og prøv igjen.\n');
  process.exit(1);
}

console.log(`\nLager Vask ${version} (ute nå: ${current})\n`);
run('npm test');
run('npx electron-builder --win dir --x64');

const asar = path.join(root, 'dist', 'win-unpacked', 'resources', 'app.asar');
fs.mkdirSync(path.join(root, 'update'), { recursive: true });
fs.copyFileSync(asar, path.join(root, 'update', 'app.asar'));
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(asar)).digest('hex');
fs.writeFileSync(latestFile, JSON.stringify({
  version,
  asarUrl: 'https://raw.githubusercontent.com/sslettene/vask/main/update/app.asar',
  sha256,
  notes,
}, null, 2) + '\n');

run('git add -A');
run(`git commit -m ${JSON.stringify(`Vask ${version}: ${notes}`)}`);
run('git push');
console.log(`\nFerdig! Vask ${version} er sendt ut. GitHub kan bruke noen minutter før den er synlig.\n`);
