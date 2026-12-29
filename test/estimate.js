'use strict';
const assert = require('assert');
const { estimate, DEFAULT_MIN } = require('../src/programs');

// Lager en tenkt strømkurve (høyeste watt per 30 sek): fylling, oppvarming, vask med pauser, sentrifugering
function curve({ heatMin, washMin, spinMin }) {
  const c = [];
  for (let i = 0; i < 4; i++) c.push(40);                       // fyller vann
  for (let i = 0; i < heatMin * 2; i++) c.push(2300);           // varmer
  for (let i = 0; i < washMin * 2; i++) c.push(i % 3 ? 160 : 4); // vasker, med pauser
  for (let i = 0; i < spinMin * 2; i++) c.push(450);            // sentrifugerer
  return c;
}
const express = curve({ heatMin: 4, washMin: 22, spinMin: 4 });   // ca. 32 min
const k40 = curve({ heatMin: 9, washMin: 95, spinMin: 12 });      // ca. 118 min
const k60 = curve({ heatMin: 18, washMin: 75, spinMin: 12 });     // ca. 107 min
const wash = (profile, program) => ({ profile, durationMin: Math.round(profile.length / 2), program });
const history = [wash(express, 'Express 40'), wash(k40, 'Kulørt 40'), wash(k60, 'Kulørt 60'), wash(k40, 'Kulørt 40')];

// 1. Kulørt 40 som går nå, 20 minutter inn: skal gjette Kulørt 40 og ca. 98 min igjen
let e = estimate({ profile: k40.slice(0, 40), elapsedMin: 20, program: null, history });
assert.equal(e.program, 'Kulørt 40'); assert.ok(Math.abs(e.remainingMin - 98) <= 2, JSON.stringify(e));
console.log('OK gjetter Kulørt 40:', e.remainingMin, 'min igjen');

// 2. 60 grader skilles fra 40 når oppvarmingen varer lenger
e = estimate({ profile: k60.slice(0, 40), elapsedMin: 20, program: null, history });
assert.equal(e.program, 'Kulørt 60'); console.log('OK gjetter Kulørt 60:', e.remainingMin, 'min igjen');

// 3. Har vasken gått lenger enn Express, kan den ikke være Express
e = estimate({ profile: k40.slice(0, 80), elapsedMin: 40, program: null, history });
assert.notEqual(e.program, 'Express 40');

// 4. Valgt program uten egne målinger: bruker Mieles tid
e = estimate({ profile: [], elapsedMin: 10, program: 'Kulørt 30 (Kort)', history });
assert.equal(e.totalMin, DEFAULT_MIN['Kulørt 30 (Kort)']); assert.equal(e.basis, 'program-miele');

// 5. Valgt program med egne målinger: bruker dem
e = estimate({ profile: [], elapsedMin: 10, program: 'Kulørt 40', history });
assert.equal(e.basis, 'program-lært'); assert.equal(e.totalMin, 118);

// 6. Ingen historikk og ikke valgt: ingen gjetning
assert.equal(estimate({ profile: k40.slice(0, 20), elapsedMin: 10, program: null, history: [] }), null);
console.log('OK valgt program og tom historikk');

// 7. Sentrifugering: samme program med 900 bruker egne 900-tider når de finnes
const h2 = [...history, { profile: k40, durationMin: 112, program: 'Kulørt 40', spin: '900' }];
assert.equal(estimate({ profile: [], elapsedMin: 0, program: 'Kulørt 40', spin: '900', history: h2 }).totalMin, 112);
assert.equal(estimate({ profile: [], elapsedMin: 0, program: 'Kulørt 40', spin: '1400', history: h2 }).totalMin, 118);
assert.equal(estimate({ profile: [], elapsedMin: 0, program: 'Kulørt 40', spin: '600', history: h2 }).totalMin, 118, 'faller tilbake til samme program');
console.log('OK sentrifugering');
