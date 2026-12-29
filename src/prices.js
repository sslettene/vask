'use strict';
// Priser for Vennesla. Alle tall er med mva.
// Strøm: Norgespris (regjeringen.no). Nettleie: Glitre Nett energiledd inkl. elavgift og Enova
// (glitrenett.no, dag kl. 06–22, natt kl. 22–06). Vann og avløp: Vennesla kommune, forbruksgebyr per m³.
const TARIFFS = [
  { from: '2026-01-01', powerOre: 50.0, gridDayOre: 45.0, gridNightOre: 30.0, waterKrM3: 53.02 },
  { from: '2027-01-01', powerOre: 56.25, gridDayOre: 48.0, gridNightOre: 33.0, waterKrM3: 53.02 },
];

function tariffAt(t) {
  const d = new Date(t);
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  let cur = TARIFFS[0];
  for (const x of TARIFFS) if (x.from <= key) cur = x;
  return cur;
}

// Hva en vask koster, delt opp. settings styrer vann per vask, vaskemiddel og egne priser.
function washCost(wash, s) {
  const tf = s.autoPrices === false
    ? { powerOre: s.priceOre, gridDayOre: s.gridDayOre, gridNightOre: s.gridNightOre, waterKrM3: s.waterKrM3 }
    : tariffAt(wash.finishedAt || Date.now());
  const kwh = (wash.energyWh || 0) / 1000;
  const nightKwh = Math.min(kwh, (wash.nightWh || 0) / 1000);
  const dayKwh = kwh - nightKwh;
  const liters = wash.durationMin < 45 ? Math.min(35, s.waterL) : s.waterL; // korte program bruker mindre vann
  const r = (x) => Math.round(x * 100) / 100;
  const power = r((kwh * tf.powerOre) / 100);
  const grid = r((dayKwh * tf.gridDayOre + nightKwh * tf.gridNightOre) / 100);
  const water = r((liters / 1000) * tf.waterKrM3);
  const soap = r(s.soapKr || 0);
  return { power, grid, water, soap, liters, total: r(power + grid + water + soap) };
}

module.exports = { TARIFFS, tariffAt, washCost };
