'use strict';

const GROUP_LETTERS = ['A', 'B', 'C', 'D'];
const LEGS = ['L1', 'L2', 'L3'];
const LEG_SUFFIX = { L1: 'a', L2: 'b', L3: 'c' };

// Milesight CTH01 CT range codes (sent as uint16 LE in 0x67-0x6a)
const RANGE_CODES = { 0: 'none', 1: '100 A', 2: '300 A', 3: '500 A', 4: '1000 A', 5: '4000 A' };

// Quantities that can be summed across channels and signed across loads
const ADDITIVE = ['kw', 'kvar', 'kva', 'a', 'kwh_fwd', 'kwh_rev', 'kvarh_fwd', 'kvarh_rev', 'kvah'];

// Per the CTH01 user guide:
// - range is set per channel (CT sizes may be mixed in a group), except 4000 A (Rogowski),
//   which the meter applies to all three channels of the group;
// - a channel's voltage reference is fixed by position: channel 1 of any group is L1,
//   channel 2 is L2, channel 3 is L3;
// - type (single-phase / three-phase) is set per group.
function defaultGroups() {
  return GROUP_LETTERS.map(() => ({
    sensor: 'ct',
    layout: 'single',
    report: 'channels',
    type: 0,
    channels: [0, 1, 2].map(() => ({ range: 0, direction: 0, key: '', label: '' }))
  }));
}

function parseChannel(id) {
  const m = /^([A-Da-d])([1-3])$/.exec(String(id || '').trim());
  if (!m) return null;
  return { group: GROUP_LETTERS.indexOf(m[1].toUpperCase()) + 1, channel: Number(m[2]) };
}

function toArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }
  return [];
}

function normalizeChannels(list) {
  if (Array.isArray(list)) return list.map(String).map((s) => s.trim().toUpperCase()).filter(parseChannel);
  if (typeof list === 'string') return normalizeChannels(list.split(/[\s,;]+/));
  return [];
}

function parseMembers(members) {
  if (Array.isArray(members)) {
    return members
      .filter((m) => m && m.load)
      .map((m) => ({ load: String(m.load).trim(), sign: Number(m.sign) < 0 ? -1 : 1 }));
  }
  if (typeof members === 'string') {
    const out = [];
    const re = /([+-])?\s*([A-Za-z0-9_][A-Za-z0-9_.:-]*)/g;
    let m;
    while ((m = re.exec(members)) !== null) {
      out.push({ load: m[2], sign: m[1] === '-' ? -1 : 1 });
    }
    return out;
  }
  return [];
}

const LAYOUTS = ['single', 'split', 'three'];

// Service types. Real power and energy are the sum of leg-to-neutral readings for every 4-wire service;
// the service only changes the meter's wiring mode, how line-to-line voltage relates to the legs,
// and which layout new groups start with.
//   wiring  value for command 0x66 (0 = 4-wire / with neutral, 1 = 3-wire / no neutral)
//   angle   degrees between adjacent legs, used to calculate line-to-line voltage (null = not calculated)
const SERVICES = {
  'split-240': { label: '120/240 V split-phase', wiring: 0, angle: 180, layout: 'split' },
  'wye-208': { label: '120/208 V (two legs of a wye)', wiring: 0, angle: 120, layout: 'split' },
  wye: { label: 'Three-phase wye (4-wire)', wiring: 0, angle: 120, layout: 'three' },
  delta: { label: 'Three-phase delta (3-wire)', wiring: 1, angle: null, layout: 'three' },
  single: { label: 'Single-phase (2-wire)', wiring: 0, angle: null, layout: 'single' }
};
const LEGACY_SERVICE = { 'split-phase': 'split-240' };

function normalizeService(v) {
  v = LEGACY_SERVICE[v] || v;
  return SERVICES[v] ? v : 'split-240';
}

// Turns the stored config-node properties into a clean meter model.
//
// Each group has a layout that decides which channels form a load:
//   single  each used channel is its own load, with its own key        (meter type: single-phase)
//   split   channels 1+2 are one load (L1 + L2), channel 3 is optional  (meter type: single-phase)
//           with report "group" the meter adds 1+2 itself              (meter type: three-phase, channel 3 unused)
//   three   channels 1-3 are one load (L1 + L2 + L3)                    (meter type: three-phase)
// Keys are stored on the channels: for split and three, channel 1 holds the key of the grouped load.
function normalizeMeter(cfg) {
  cfg = cfg || {};
  const service = normalizeService(cfg.service);
  const groups = defaultGroups();
  toArray(cfg.groups).slice(0, 4).forEach((g, i) => {
    if (!g) return;
    const sensor = g.sensor === 'rogowski' ? 'rogowski' : 'ct';
    let layout = LAYOUTS.includes(g.layout) ? g.layout : Number(g.type) === 1 ? 'three' : 'single';
    // Without a neutral, only whole-group (three-wire) measurement makes sense.
    if (service === 'delta') layout = 'three';
    const meterTotals = layout === 'three' || (layout === 'split' && g.report === 'group');
    groups[i].sensor = sensor;
    groups[i].layout = layout;
    groups[i].report = layout === 'split' && g.report === 'group' ? 'group' : 'channels';
    groups[i].type = meterTotals ? 1 : 0;
    (g.channels || []).slice(0, 3).forEach((c, j) => {
      if (!c) return;
      let range = Number(c.range);
      // 0.1.x stored one range per group and a leg per channel
      if (c.range === undefined) range = c.leg && c.leg !== 'unused' ? Number(g.range) || 0 : 0;
      if (!Number.isInteger(range) || range < 0 || range > 5) range = 0;
      if (sensor === 'rogowski') range = range ? 5 : 0;
      else if (range === 5) range = 0;
      const ch = groups[i].channels[j];
      ch.range = range;
      ch.direction = Number(c.direction) === 1 ? 1 : 0;
      ch.key = c.key ? String(c.key).trim() : '';
      ch.label = c.label ? String(c.label).trim() : '';
    });
    // The meter's group total would include channel 3, so it can't be a separate load.
    if (groups[i].report === 'group') groups[i].channels[2] = { range: 0, direction: 0, key: '', label: '' };
  });

  // Fixed by the hardware: V1/V2/V3 are the references for channel 1/2/3 of every group.
  const voltages = [{ leg: 'L1' }, { leg: 'L2' }, { leg: 'L3' }];

  const loads = [];
  const seenKeys = new Set();
  function addLoad(key, label, channels, totalGroup) {
    if (!key || seenKeys.has(key) || !channels.length) return;
    seenKeys.add(key);
    const load = { key, label: label || key, role: 'circuit', channels };
    if (totalGroup) load.totalGroup = totalGroup;
    loads.push(load);
  }
  groups.forEach((g, i) => {
    const id = (c) => GROUP_LETTERS[i] + (c + 1);
    const used = (c) => g.channels[c].range > 0;
    const grouped = g.layout === 'split' ? [0, 1] : g.layout === 'three' ? [0, 1, 2] : [];
    if (grouped.length) addLoad(g.channels[0].key, g.channels[0].label, grouped.filter(used).map(id), g.type === 1 ? i + 1 : 0);
    for (let c = 0; c < 3; c++) {
      if (grouped.includes(c) || !used(c)) continue;
      addLoad(g.channels[c].key, g.channels[c].label, [id(c)]);
    }
  });

  // 0.1.x listed loads separately, by channel
  toArray(cfg.loads)
    .filter((l) => l && l.key)
    .forEach((l) => addLoad(String(l.key).trim(), l.label ? String(l.label) : '', normalizeChannels(l.channels)));

  const virtualLoads = toArray(cfg.virtualLoads)
    .filter((l) => l && l.key)
    .map((l) => ({
      key: String(l.key).trim(),
      label: l.label ? String(l.label) : String(l.key),
      role: 'virtual',
      members: parseMembers(l.members)
    }));

  return {
    name: cfg.name || '',
    devEui: String(cfg.devEui || '').trim().toLowerCase(),
    applicationId: String(cfg.applicationId || '').trim(),
    service,
    groups,
    voltages,
    loads,
    virtualLoads,
    applicationName: cfg.applicationName || 'energy_meters',
    tenantName: cfg.tenantName || '',
    location: cfg.location || ''
  };
}

function channelUsed(meter, group, channel) {
  const g = meter.groups[group - 1];
  const c = g && g.channels[channel - 1];
  return !!(c && c.range > 0);
}

// The leg follows the channel's position in its group, and only used channels have one.
function channelLeg(meter, group, channel) {
  return channelUsed(meter, group, channel) ? LEGS[channel - 1] : null;
}

module.exports = {
  GROUP_LETTERS,
  LEGS,
  LEG_SUFFIX,
  RANGE_CODES,
  ADDITIVE,
  LAYOUTS,
  SERVICES,
  normalizeService,
  defaultGroups,
  parseChannel,
  parseMembers,
  normalizeMeter,
  channelUsed,
  channelLeg
};
