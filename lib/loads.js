'use strict';

const { ADDITIVE, LEG_SUFFIX, SERVICES, parseChannel, channelLeg } = require('./model');

// Quantities the meter always reports per channel, even for a three-phase group.
const PER_CHANNEL = ['a', 'thdi'];

// Field keys a load needs before it can be released.
// A three-phase group reports power, energy and power factor as one group value, not per channel.
function requiredKeys(meter, load, quantities) {
  const keys = [];
  if (load.totalGroup) {
    for (const q of quantities) {
      if (PER_CHANNEL.includes(q) || q === 'v') continue;
      keys.push(`g${load.totalGroup}.tot.${q}`);
    }
  }
  for (const id of load.channels) {
    const p = parseChannel(id);
    if (!p || !channelLeg(meter, p.group, p.channel)) continue;
    for (const q of quantities) {
      if (q === 'v') continue;
      if (load.totalGroup && !PER_CHANNEL.includes(q)) continue;
      keys.push(`g${p.group}.ch${p.channel}.${q}`);
    }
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

  const reading = { legs };
  const ll = lineToLine(meter, legs);
  if (Object.keys(ll).length) reading.ll = ll;
  if (load.totalGroup) {
    const total = {};
    for (const q of [...ADDITIVE, 'pf']) {
      const v = fields[`g${load.totalGroup}.tot.${q}`];
      if (typeof v === 'number') total[q] = v;
    }
    reading.total = total;
  }
  return reading;
}

// Line-to-line voltage from two leg-to-neutral voltages and the angle between them:
// 180° (120/240 split-phase) gives Va + Vb; 120° (wye, 120/208) gives sqrt(Va² + Vb² + Va·Vb).
function lineToLine(meter, legs) {
  const service = SERVICES[meter.service];
  const out = {};
  if (!service || !service.angle) return out;
  const pairs = service.angle === 180 ? [['L1', 'L2', 'ab']] : [['L1', 'L2', 'ab'], ['L2', 'L3', 'bc'], ['L3', 'L1', 'ca']];
  for (const [x, y, name] of pairs) {
    const a = legs[x] && legs[x].v;
    const b = legs[y] && legs[y].v;
    if (typeof a !== 'number' || typeof b !== 'number') continue;
    out[name] = service.angle === 180 ? a + b : Math.sqrt(a * a + b * b + a * b);
  }
  return out;
}

// Load totals: the meter's group values for a three-phase group, otherwise the sum of the legs.
function totalsOf(reading) {
  if (reading.total) return reading.total;
  const total = {};
  for (const q of ADDITIVE) {
    const vals = Object.values(reading.legs).map((l) => l[q]).filter((v) => typeof v === 'number');
    if (vals.length) total[q] = vals.reduce((a, b) => a + b, 0);
  }
  return total;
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
  const totals = members.map((m) => ({ sign: m.sign, t: totalsOf(m.reading) }));
  const total = {};
  for (const q of ADDITIVE) {
    if (!totals.every((m) => typeof m.t[q] === 'number')) continue;
    total[q] = totals.reduce((sum, m) => sum + m.sign * m.t[q], 0);
  }
  if (typeof total.kw === 'number' && typeof total.kva === 'number' && total.kva !== 0) total.pf = total.kw / total.kva;
  return { legs, total };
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
  const total = totalsOf(reading);
  for (const [q, name] of Object.entries(TOTALS)) {
    if (typeof total[q] === 'number') obj[name] = round(total[q]);
  }
  if (reading.total && typeof reading.total.pf === 'number') obj.pf_total = round(reading.total.pf);
  if (reading.ll) {
    const lls = [];
    for (const [name, v] of Object.entries(reading.ll)) {
      obj['volts_ll_' + name] = round(v);
      lls.push(v);
    }
    if (lls.length > 1) obj.volts_ll_avg = round(lls.reduce((a, b) => a + b, 0) / lls.length);
  }
  for (const q of ['kvar', 'kvarh_fwd', 'kvarh_rev', 'kvah']) {
    if (reading.total && typeof reading.total[q] === 'number') obj[WIDE_NAMES[q] + '_total'] = round(reading.total[q]);
  }
  return obj;
}

module.exports = { requiredKeys, buildLoadReading, combineReadings, totalsOf, toWideObject };
