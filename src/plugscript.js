'use strict';
// Lager programmet som kjører på selve Shelly pluggen.
// Skrevet i enkel, gammeldags JavaScript fordi pluggen bare forstår en liten del av språket.

const crypto = require('crypto');

const SCRIPT_NAME = 'vask';
const SCRIPT_VERSION = 8;
const { PARTY, blinkSteps, blinkStepMs } = require('./devices');

// Tekstene i varslene
const TEXT = {
  doneTitle: 'Vasken er ferdig',
  doneBody: 'Husk tøy i maskin',
  nagTitle: 'Tøyet ligger fortsatt i maskinen',
  nagBody: 'Ta tøyet din tulling',
};

// Pluggen takler ikke norske tegn i det den sender. Vi skriver dem som \u00e5 osv,
// så meldingen er ren ASCII og ntfy gjør dem om til æ, ø og å igjen.
function asc(text) {
  return String(text).replace(/[^\x20-\x7e]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

function buildScript(cfg) {
  const c = {
    v: SCRIPT_VERSION,
    topic: cfg.ntfyTopic,
    ntfy: (cfg.ntfyServer || 'https://ntfy.sh').replace(/\/+$/, ''),
    phone: !!cfg.phone && !!cfg.ntfyTopic,
    hue: !!cfg.hue && !!cfg.hueKey && Array.isArray(cfg.hueLights) && cfg.hueLights.length > 0,
    hueV1: !!cfg.hueV1 && Array.isArray(cfg.hueNums) && cfg.hueNums.length > 0,
    nums: cfg.hueNums || [],
    steps: blinkSteps((cfg.hueNums || cfg.hueLights || []).length),
    stepMs: blinkStepMs((cfg.hueNums || cfg.hueLights || []).length),
    colors: PARTY,
    hueIp: cfg.hueIp || '',
    hueKey: cfg.hueKey || '',
    lights: cfg.hueLights || [],
    startW: Number(cfg.startW), startSec: Number(cfg.startSec),
    doneW: Number(cfg.doneW), doneMin: Number(cfg.doneMin),
    nag: !!cfg.nag, nagMin: Number(cfg.nagMin), maxNags: Number(cfg.maxNags),
    sTopic: cfg.ntfyTopic ? cfg.ntfyTopic + '-status' : '',
    tDone: asc(TEXT.doneTitle),
    mDone: asc(TEXT.doneBody),
    tNag: asc(TEXT.nagTitle),
    mNag: asc(TEXT.nagBody),
    tTest: asc('Test fra Vask'),
    mTest: asc(TEXT.doneBody),
  };
  // Fingeravtrykk av innstillingene. Pluggen oppgir det i status(), så både Pi og PC
  // kan se hva som faktisk ligger der, uansett hvem som la det inn.
  c.h = crypto.createHash('sha1').update(JSON.stringify(c)).digest('hex').slice(0, 12);
  return `// Vask: sier fra naar vasken er ferdig. Lagt inn automatisk av Vask-appen.
var CFG = ${JSON.stringify(c)};
var st = { state: "idle", started: 0, highSince: 0, lowSince: 0, finished: 0, nags: 0, lastAlert: 0, busy: false, phone: null, sawOn: false, offSince: 0 };

function now() { return Shelly.getComponentStatus("sys").uptime; }

function power() {
  var types = ["pm1", "switch", "em1"];
  for (var i = 0; i < types.length; i++) {
    var s = Shelly.getComponentStatus(types[i], 0);
    if (s && typeof s.apower === "number") return s.apower;
  }
  return null;
}

function dur(sec) {
  var m = Math.round(sec / 60);
  var h = Math.floor(m / 60);
  m = m % 60;
  if (h === 0) return m + " min";
  return h + " t " + (m < 10 ? "0" : "") + m + " min";
}

// Sender til telefonen. cb kalles etter forste forsok, nye forsok skjer i bakgrunnen.
function phone(title, msg, cb) {
  if (!CFG.phone) { if (cb) cb(); return; }
  var body = '{"topic":"' + CFG.topic + '","title":"' + title + '","message":"' + msg + '","priority":4,"tags":["basket"]}';
  var tries = 0;
  function send() {
    tries++;
    Shelly.call("HTTP.Request", { method: "POST", url: CFG.ntfy + "/", body: body, headers: { "Content-Type": "application/json" }, timeout: 15 }, function (res, err) {
      var ok = err === 0 && res && res.code < 300;
      st.phone = { ok: ok, code: res ? res.code : err, at: now(), tries: tries };
      if (!ok && tries < 3) Timer.set(30000, false, send);
      if (tries === 1 && cb) cb();
    });
  }
  send();
}

function hueReq(method, id, body, cb) {
  var p = { method: method, url: "https://" + CFG.hueIp + "/clip/v2/resource/light/" + id, headers: { "hue-application-key": CFG.hueKey }, ssl_ca: "*", timeout: 5 };
  if (body) { p.body = body; p.headers["Content-Type"] = "application/json"; }
  Shelly.call("HTTP.Request", p, function (res, err) { cb(err === 0 && res && res.code < 300 ? res : null); });
}

function eachLight(fn, done) {
  var i = 0;
  function next() {
    if (i >= CFG.lights.length) { done(); return; }
    var id = CFG.lights[i]; i++;
    fn(id, next);
  }
  next();
}

var saved = {};
var COL = CFG.colors;

function ms() {
  if (typeof Shelly.getUptimeMs === "function") return Shelly.getUptimeMs();
  return now() * 1000;
}

function blink() {
  if (!CFG.hue || st.busy) return;
  st.busy = true;
  saved = {};
  if (CFG.hueV1) { blinkV1(); return; }
  eachLight(function (id, next) {
    hueReq("GET", id, null, function (res) {
      if (res) {
        try {
          var l = JSON.parse(res.body).data[0];
          var s = { on: l.on.on, bri: l.dimming ? l.dimming.brightness : null, mirek: null, x: null, y: null, color: !!l.color };
          if (l.color_temperature && l.color_temperature.mirek_valid) s.mirek = l.color_temperature.mirek;
          else if (l.color) { s.x = l.color.xy.x; s.y = l.color.xy.y; }
          saved[id] = s;
        } catch (e) {}
      }
      next();
    });
  }, function () { st.t0 = ms(); cycle(0); });
}

// ---- Rask vei: vanlig http til broen, festfarger i maks 3 sekunder ----
function v1Req(method, path, body, cb) {
  var p = { method: method, url: "http://" + CFG.hueIp + "/api/" + CFG.hueKey + "/lights/" + path, timeout: 3 };
  if (body) { p.body = body; p.headers = { "Content-Type": "application/json" }; }
  Shelly.call("HTTP.Request", p, function (res, err) { cb(err === 0 && res && res.code < 300 ? res : null); });
}

function eachNum(fn, done) {
  var i = 0;
  function next() {
    if (i >= CFG.nums.length) { done(); return; }
    var n = CFG.nums[i]; var j = i; i++;
    fn(n, j, next);
  }
  next();
}

function blinkV1() {
  eachNum(function (n, j, next) {
    v1Req("GET", n, null, function (res) {
      if (res) { try { saved[n] = JSON.parse(res.body).state; } catch (e) {} }
      next();
    });
  }, function () { st.t0 = ms(); partyV1(0); });
}

// Alle lampene faar beskjed samtidig, og neste fargeskift venter til alle har svart
function partyV1(i) {
  if (i >= CFG.steps || ms() - st.t0 >= 3000) { Timer.set(150, false, restoreV1); return; }
  if (CFG.nums.length > 4) { partySeq(i); return; } // pluggen taaler maks 5 samtidige kall
  var s0 = ms();
  var left = CFG.nums.length;
  function done() {
    left--;
    if (left > 0) return;
    var wait = CFG.stepMs - (ms() - s0);
    if (wait < 20) wait = 20;
    Timer.set(wait, false, function () { partyV1(i + 1); });
  }
  for (var j = 0; j < CFG.nums.length; j++) {
    var c = COL[(i + j * 3) % COL.length];
    v1Req("PUT", CFG.nums[j] + "/state", '{"on":true,"bri":254,"xy":[' + c[0] + ',' + c[1] + '],"transitiontime":0}', done);
  }
}

function partySeq(i) {
  eachNum(function (n, j, next) {
    var c = COL[(i + j * 3) % COL.length];
    v1Req("PUT", n + "/state", '{"on":true,"bri":254,"xy":[' + c[0] + ',' + c[1] + '],"transitiontime":0}', function () { next(); });
  }, function () { Timer.set(50, false, function () { partyV1(i + 1); }); });
}

function restoreV1() {
  eachNum(function (n, j, next) {
    var s = saved[n];
    if (!s) { next(); return; }
    var b = '{"on":' + (s.on ? "true" : "false") + ',"transitiontime":4';
    if (s.on) {
      if (typeof s.bri === "number") b += ',"bri":' + s.bri;
      if (s.colormode === "ct" && s.ct) b += ',"ct":' + s.ct;
      else if (s.xy) b += ',"xy":[' + s.xy[0] + ',' + s.xy[1] + ']';
    }
    b += '}';
    v1Req("PUT", n + "/state", b, function () { next(); });
  }, function () { st.busy = false; });
}

// ---- Reserve: kryptert vei (tregere) ----
function cycle(i) {
  if (i >= 4 || ms() - st.t0 >= 3000) { restore(); return; }
  var k = 0;
  eachLight(function (id, next) {
    var s = saved[id];
    var c = COL[(i + (k++) * 3) % COL.length];
    var b = '{"on":{"on":true},"dimming":{"brightness":100},' + (s && s.color ? '"color":{"xy":{"x":' + c[0] + ',"y":' + c[1] + '}},' : '') + '"dynamics":{"duration":0}}';
    hueReq("PUT", id, b, function () { next(); });
  }, function () { Timer.set(100, false, function () { cycle(i + 1); }); });
}

function restore() {
  eachLight(function (id, next) {
    var s = saved[id];
    if (!s) { next(); return; }
    var b = '{"on":{"on":' + (s.on ? "true" : "false") + '},"dynamics":{"duration":300}';
    if (s.on) {
      if (s.bri !== null) b += ',"dimming":{"brightness":' + s.bri + '}';
      if (s.mirek !== null) b += ',"color_temperature":{"mirek":' + s.mirek + '}';
      else if (s.x !== null) b += ',"color":{"xy":{"x":' + s.x + ',"y":' + s.y + '}}';
    }
    b += '}';
    hueReq("PUT", id, b, function () { next(); });
  }, function () { st.busy = false; });
}

function alertDone() {
  phone(CFG.tDone, CFG.mDone, blink);
}

var OFF_ON_W = 0.8, OFF_W = 0.3, OFF_SEC = 15;

// Stille statusmeldinger til telefonsiden: "plug running", "plug done 88", "plug idle"
function pushStatus(text) {
  if (!CFG.sTopic) return;
  var body = '{"topic":"' + CFG.sTopic + '","message":"' + text + '","priority":1}';
  Shelly.call("HTTP.Request", { method: "POST", url: CFG.ntfy + "/", body: body, headers: { "Content-Type": "application/json" }, timeout: 15 }, function () {});
}

// Mens vasken er ferdig: se etter "tatt ut" fra telefonen hvert minutt
var ackTicks = 0;
function pollAck() {
  if (!CFG.sTopic) return;
  Shelly.call("HTTP.Request", { method: "GET", url: CFG.ntfy + "/" + CFG.sTopic + "/json?poll=1&since=2m", timeout: 15 }, function (res, err) {
    if (err === 0 && res && res.code === 200 && res.body && res.body.indexOf('"message":"ACK-VASK"') >= 0) ack();
  });
}

function tick() {
  var p = power();
  if (p === null) return;
  var t = now();
  if (st.state === "idle" || st.state === "done") {
    if (p >= CFG.startW) {
      if (!st.highSince) st.highSince = t;
      if (t - st.highSince >= CFG.startSec) {
        st.state = "running"; st.started = st.highSince; st.highSince = 0; st.lowSince = 0; st.nags = 0;
        pushStatus("plug running");
      }
    } else { st.highSince = 0; }
  } else if (st.state === "running") {
    if (p < CFG.doneW) {
      if (!st.lowSince) st.lowSince = t;
      if (t - st.lowSince >= CFG.doneMin * 60) {
        st.state = "done"; st.finished = st.lowSince; st.lowSince = 0; st.lastAlert = t; st.sawOn = false; st.offSince = 0;
        alertDone();
        pushStatus("plug done " + Math.round((st.finished - st.started) / 60));
      }
    } else { st.lowSince = 0; }
  }
  // Maskinen skrudd av etter vasken (fra standby til 0 W): toyet er tatt ut
  if (st.state === "done") {
    if (p >= OFF_ON_W) { st.sawOn = true; st.offSince = 0; }
    else if (st.sawOn && p < OFF_W) {
      if (!st.offSince) st.offSince = t;
      if (t - st.offSince >= OFF_SEC) { ack(); return; }
    } else { st.offSince = 0; }
  }
  if (st.state === "done") {
    ackTicks++;
    if (ackTicks >= 12) { ackTicks = 0; pollAck(); }
  }
  if (st.state === "done" && CFG.nag && st.nags < CFG.maxNags && t - st.lastAlert >= CFG.nagMin * 60) {
    st.nags++; st.lastAlert = t;
    phone(CFG.tNag, CFG.mNag, blink);
  }
}

// Kalles fra PC-appen
function ack() { if (st.state === "done") { st.state = "idle"; st.nags = 0; pushStatus("plug idle"); } return st.state; }
function testAlert() { phone(CFG.tTest, CFG.mTest, blink); return "ok"; }
function status() { return JSON.stringify({ v: CFG.v, h: CFG.h, state: st.state, up: now(), phone: st.phone }); }

Timer.set(5000, true, tick);
`;
}

function scriptHash(code) {
  return crypto.createHash('sha1').update(code).digest('hex').slice(0, 12);
}

// Fingeravtrykket som ligger inne i et ferdig program
function scriptTag(code) {
  const m = code.match(/"h":"([0-9a-f]{12})"/);
  return m ? m[1] : null;
}

// Leser oppsettet tilbake fra et program som alt ligger på pluggen, så en ny Pi kan
// ta over uten at noen må skrive inn koder på nytt. Returnerer null hvis det ikke er vårt.
function readConfig(code) {
  const m = String(code || '').match(/^var CFG = (\{.*\});$/m);
  let c; try { c = JSON.parse(m[1]); } catch (_) { return null; }
  if (!/^[\w-]{1,64}$/.test(c.topic || '')) return null;
  const out = { ntfyTopic: c.topic, ntfyServer: c.ntfy, phone: c.phone, nag: c.nag, plugAlerts: true };
  for (const k of ['startW', 'startSec', 'doneW', 'doneMin', 'nagMin', 'maxNags']) if (Number.isFinite(c[k])) out[k] = c[k];
  if (c.hueKey) Object.assign(out, { hue: c.hue, hueIp: c.hueIp, hueKey: c.hueKey, _hueLights: c.lights || [], _hueNums: c.nums || [], _hueV1: !!c.hueV1 });
  return out;
}

module.exports = { readConfig, scriptTag, buildScript, scriptHash, SCRIPT_NAME, SCRIPT_VERSION, TEXT };
