'use strict';

const { ADDITIVE, LEG_SUFFIX, SERVICES, parseChannel, channelLeg } = require('./model');

// Quantities the meter always reports per channel, even for a group in three-phase mode.
const PER_CHANNEL = ['a', 'thdi'];

// The field keys that satisfy each required quantity of a load, or null while any is missing.
// A quantity is satisfied by the load's channel values, or, for a load that spans a whole group, by the
// group value the meter sends when that group is in three-phase mode. Whichever mode the meter is in, the
// load is released; the meter config does not need to know the mode.
function resolveKeys(load, quantities, has) {
  const keys = [];
  for (const q of quantities) {
    if (q === 'v') continue;
    const channelKeys = [];
    for (const id of load.channels) {
      const p = parseChannel(id);
      if (p) channelKeys.push(`g${p.group}.ch${p.channel}.${q}`);
    }
    if (channelKeys.length && channelKeys.every(has)) {
      keys.push(...channelKeys);
      continue;
    }
    const groupKey = `g${load.group}.tot.${q}`;
    if (load.group && !PER_CHANNEL.includes(q) && has(groupKey)) {
      keys.push(groupKey);
      continue;
    }
    return null;
  }
  return keys;
}

// A reading is { legs: { L1: { kw, kwh_fwd, pf, v, ... }, L2: {...} }, groupTotal?: {...}, ll?: {...} }.
function buildLoadReading(meter, load, fields) {
  const legs = {};
  const perLeg = {};

  for (const id of load.channels) {
    const p = parseChannel(id);
    if (!p) continue;
    const leg = channelLeg(p.channel);
    const prefix = `g${p.group}.ch${p.channel}.`;
    const values = {};
    for (const q of ADDITIVE) {
      if (typeof fields[prefix + q] === 'number') values[q] = fields[prefix + q];
    }
    const pf = fields[prefix + 'pf'];
    const thdi = fields[prefix + 'thdi'];
    if (!Object.keys(values).length && typeof pf !== 'number') continue;
    legs[leg] = legs[leg] || {};
    perLeg[leg] = perLeg[leg] || { channels: 0, pf: [], thdi: [] };
    perLeg[leg].channels++;
    for (const [q, v] of Object.entries(values)) legs[leg][q] = (legs[leg][q] || 0) + v;
    if (typeof pf === 'number') perLeg[leg].pf.push(pf);
    if (typeof thdi === 'number') perLeg[leg].thdi.push(thdi);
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
  if (load.group) {
    const total = {};
    for (const q of [...ADDITIVE, 'pf']) {
      const v = fields[`g${load.group}.tot.${q}`];
      if (typeof v === 'number') total[q] = v;
    }
    if (Object.keys(total).length) reading.groupTotal = total;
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

// Load totals: the sum of the legs, with any gap filled from the group values the meter sent in
// three-phase mode. Virtual loads carry their own total.
function totalsOf(reading) {
  if (reading.total) return reading.total;
  const total = {};
  for (const q of ADDITIVE) {
    const vals = Object.values(reading.legs).map((l) => l[q]).filter((v) => typeof v === 'number');
    if (vals.length) total[q] = vals.reduce((a, b) => a + b, 0);
    else if (reading.groupTotal && typeof reading.groupTotal[q] === 'number') total[q] = reading.groupTotal[q];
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
  if (reading.groupTotal && typeof reading.groupTotal.pf === 'number') obj.pf_total = round(reading.groupTotal.pf);
  if (reading.ll) {
    const lls = [];
    for (const [name, v] of Object.entries(reading.ll)) {
      obj['volts_ll_' + name] = round(v);
      lls.push(v);
    }
    if (lls.length > 1) obj.volts_ll_avg = round(lls.reduce((a, b) => a + b, 0) / lls.length);
  }
  for (const q of ['kvar', 'kvarh_fwd', 'kvarh_rev', 'kvah']) {
    if (reading.groupTotal && typeof reading.groupTotal[q] === 'number') obj[WIDE_NAMES[q] + '_total'] = round(reading.groupTotal[q]);
  }
  return obj;
}

module.exports = { PER_CHANNEL, resolveKeys, buildLoadReading, combineReadings, totalsOf, toWideObject };
