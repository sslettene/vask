'use strict';
// Programmene på Miele W 3241 og anslag for hvor lenge de varer.
// Startverdiene er omtrentlige tider fra Mieles bruksanvisning for samme maskinserie
// (W 3240-familien, full maskin). De erstattes av egne målte tider så snart et program
// er kjørt og merket i appen.

// Mest brukt hjemme: Kulørt 30, 40 og 60, av og til med Kort-knappen, og Express.
// Kort-tidene er grove anslag (ca. 75 % av vanlig tid) til appen har målt dem selv.
const COMMON = [
  ['Kulørt 30', 100],
  ['Kulørt 30 (Kort)', 75],
  ['Kulørt 40', 119],
  ['Kulørt 40 (Kort)', 89],
  ['Kulørt 60', 109],
  ['Kulørt 60 (Kort)', 82],
  ['Express 40', 32],
];
const OTHER = [
  ['Kulørt 95', 129],
  ['Lettstelt 30', 75],
  ['Lettstelt 40', 79],
  ['Lettstelt 60', 90],
  ['Finvask 30', 56],
  ['Finvask 40', 59],
  ['Mørkt tøy 40', 70],
  ['Jeans 40', 60],
  ['Skjorter 40', 72],
  ['Automatic', 78],
  ['Ull 30', 39],
  ['Silke 30', 36],
  ['Ekstra skylling', 25],
  ['Pumpe/Sentrifugering', 8],
];
const PROGRAMS = [...COMMON, ...OTHER];

// Sentrifugering, som på maskinen. 1400 er standard.
const SPINS = ['1400', '1200', '900', '600', '400', 'Skyllestopp', 'Uten sentrifugering'];
const spinOf = (w) => (w && w.spin) || '1400';
const DEFAULT_MIN = Object.fromEntries(PROGRAMS);

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Hvor like to strømkurver er (lavere = likere). Ser på mønsteret, ikke nøyaktige watt.
function distance(cur, other) {
  const n = cur.length;
  if (!other || other.length < n) return Infinity; // den andre vasken var ferdig før dette tidspunktet
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(Math.log1p(cur[i] || 0) - Math.log1p(other[i] || 0));
  return sum / n;
}

// Anslag for vasken som går nå.
// profile: høyeste watt per 30 sek siden start. history: tidligere vasker (nyeste først).
function estimate({ profile, elapsedMin, program, spin, history }) {
  const sp = spin || '1400';
  history = history.filter((w) => !w.uncertain); // vasker med hull i målingen har usikker varighet
  const withProg = (name, s) => history.filter((w) => w.program === name && (!s || spinOf(w) === s)).map((w) => w.durationMin);

  // 1. Valgt program: egne tider med samme sentrifugering, så samme program, ellers Mieles tid
  if (program) {
    const exact = withProg(program, sp);
    const any = exact.length ? exact : withProg(program, null);
    const total = any.length ? median(any) : DEFAULT_MIN[program];
    if (total) return result(total, elapsedMin, any.length ? 'program-lært' : 'program-miele', program);
  }

  // 2. Gjett ut fra like vasker før (trenger minst 2 minutter med måling)
  if (!profile || profile.length < 4) return null;
  const cands = history
    .filter((w) => Array.isArray(w.profile) && w.profile.length >= 4)
    .map((w) => ({ w, d: distance(profile, w.profile) }))
    .filter((c) => Number.isFinite(c.d))
    .sort((a, b) => a.d - b.d)
    .slice(0, 3);
  if (!cands.length) return null;

  // Vektet etter hvor like de er
  const ws = cands.map((c) => ({ v: c.w.durationMin, k: 1 / (c.d + 0.05) }));
  ws.sort((a, b) => a.v - b.v);
  const half = ws.reduce((s, x) => s + x.k, 0) / 2;
  let acc = 0, total = ws[ws.length - 1].v;
  for (const x of ws) { acc += x.k; if (acc >= half) { total = x.v; break; } }

  const best = cands[0];
  const guess = best.w.program || null;
  return result(total, elapsedMin, 'gjettet', guess, best.d);
}

function result(totalMin, elapsedMin, basis, program, dist) {
  const remainingMin = Math.round(totalMin - elapsedMin);
  return { totalMin: Math.round(totalMin), remainingMin, basis, program: program || null, sure: dist === undefined ? true : dist < 0.6 };
}

module.exports = { PROGRAMS, COMMON, OTHER, SPINS, DEFAULT_MIN, estimate, distance };
