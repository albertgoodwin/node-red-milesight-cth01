'use strict';

const { ADDITIVE, LEG_SUFFIX, parseChannel, channelLeg } = require('./model');

// Field keys a load needs before it can be released.
function requiredKeys(meter, load, quantities) {
  const keys = [];
  for (const id of load.channels) {
    const p = parseChannel(id);
    if (!p || !channelLeg(meter, p.group, p.channel)) continue;
    for (const q of quantities) keys.push(`g${p.group}.ch${p.channel}.${q}`);
  }
  return keys;
}

// A reading is { legs: { L1: { kw, kwh_fwd, pf, v, ... }, L2: {...} } }.
function buildLoadReading(meter, load, fields) {
  const legs = {};
  const perLeg = {};

  for (const id of load.channels) {
    const p = parseChannel(id);
    if (!p) continue;
    const leg = channelLeg(meter, p.group, p.channel);
    if (!leg) continue;
    const prefix = `g${p.group}.ch${p.channel}.`;
    legs[leg] = legs[leg] || {};
    perLeg[leg] = perLeg[leg] || { channels: 0, pf: [], thdi: [] };
    perLeg[leg].channels++;

    for (const q of ADDITIVE) {
      const v = fields[prefix + q];
      if (typeof v === 'number') legs[leg][q] = (legs[leg][q] || 0) + v;
    }
    if (typeof fields[prefix + 'pf'] === 'number') perLeg[leg].pf.push(fields[prefix + 'pf']);
    if (typeof fields[prefix + 'thdi'] === 'number') perLeg[leg].thdi.push(fields[prefix + 'thdi']);
  }

  for (const leg of Object.keys(legs)) {
    const r = legs[leg];
    const info = perLeg[leg];
    if (typeof r.kw === 'number' && typeof r.kva === 'number' && r.kva !== 0) {
      r.pf = r.kw / r.kva;
    } else if (info.channels === 1 && info.pf.length === 1) {
      r.pf = info.pf[0];
    }
    if (info.channels === 1 && info.thdi.length === 1) r.thdi = info.thdi[0];
    addVoltage(meter, leg, r, fields);
  }

  return { legs };
}

function addVoltage(meter, leg, r, fields) {
  meter.voltages.forEach((v, i) => {
    if (v.leg !== leg) return;
    if (typeof fields[`v${i + 1}.v`] === 'number') r.v = fields[`v${i + 1}.v`];
    if (typeof fields[`v${i + 1}.thdv`] === 'number') r.thdv = fields[`v${i + 1}.thdv`];
  });
}

// Virtual load = signed sum of member readings, leg by leg.
// A quantity is only produced on a leg when every member that has that leg reports it.
function combineReadings(members) {
  const legs = {};
  const legNames = new Set();
  members.forEach((m) => Object.keys(m.reading.legs).forEach((l) => legNames.add(l)));

  for (const leg of legNames) {
    const having = members.filter((m) => m.reading.legs[leg]);
    const r = {};
    for (const q of ADDITIVE) {
      if (!having.every((m) => typeof m.reading.legs[leg][q] === 'number')) continue;
      r[q] = having.reduce((sum, m) => sum + m.sign * m.reading.legs[leg][q], 0);
    }
    if (typeof r.kw === 'number' && typeof r.kva === 'number' && r.kva !== 0) r.pf = r.kw / r.kva;
    const withV = having.find((m) => typeof m.reading.legs[leg].v === 'number');
    if (withV) r.v = withV.reading.legs[leg].v;
    legs[leg] = r;
  }
  return { legs };
}

const WIDE_NAMES = {
  kw: 'act_power',
  kva: 'aprt_power',
  a: 'current',
  pf: 'pf',
  v: 'volts_ln',
  kwh_fwd: 'act_energy',
  kwh_rev: 'act_ret_energy',
  kvar: 'kvar',
  kvarh_fwd: 'kvarh_fwd',
  kvarh_rev: 'kvarh_rev',
  kvah: 'kvah',
  thdi: 'thdi',
  thdv: 'thdv'
};

const TOTALS = { kw: 'act_power_total', kva: 'aprt_power_total', a: 'current_total', kwh_fwd: 'act_energy_total', kwh_rev: 'act_ret_energy_total' };

function round(v) {
  return Math.round(v * 1e6) / 1e6;
}

// Flat single-meter keys: L1 -> _a, L2 -> _b, L3 -> _c, plus *_total for summable values.
function toWideObject(reading) {
  const obj = {};
  for (const [leg, values] of Object.entries(reading.legs)) {
    const suffix = LEG_SUFFIX[leg];
    if (!suffix) continue;
    for (const [q, v] of Object.entries(values)) {
      if (WIDE_NAMES[q] && typeof v === 'number') obj[`${WIDE_NAMES[q]}_${suffix}`] = round(v);
    }
  }
  for (const [q, name] of Object.entries(TOTALS)) {
    const vals = Object.values(reading.legs).map((l) => l[q]).filter((v) => typeof v === 'number');
    if (vals.length) obj[name] = round(vals.reduce((a, b) => a + b, 0));
  }
  return obj;
}

module.exports = { requiredKeys, buildLoadReading, combineReadings, toWideObject };
