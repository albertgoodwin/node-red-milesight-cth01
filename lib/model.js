'use strict';

const GROUP_LETTERS = ['A', 'B', 'C', 'D'];
const LEGS = ['L1', 'L2', 'L3'];
const LEG_SUFFIX = { L1: 'a', L2: 'b', L3: 'c' };

// Milesight CTH01 CT range codes (sent as uint16 LE in 0x67-0x6a)
const RANGE_CODES = { 0: 'none', 1: '100 A', 2: '300 A', 3: '500 A', 4: '1000 A', 5: '4000 A' };

// Quantities that can be summed across channels and signed across loads
const ADDITIVE = ['kw', 'kvar', 'kva', 'a', 'kwh_fwd', 'kwh_rev', 'kvarh_fwd', 'kvarh_rev', 'kvah'];

const LAYOUTS = ['single', 'split', 'three'];
const MODES = ['single', 'three'];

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

function emptyChannel() {
  return { key: '', label: '' };
}

function defaultGroups() {
  return GROUP_LETTERS.map(() => ({ layout: 'single', channels: [0, 1, 2].map(emptyChannel) }));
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

// --- CT settings (what cth01-write-settings sends, and what the meter reports back) ---------------------

// One group's settings in the meter: sensor (ct / rogowski), mode (single / three) and, per channel,
// a range code and a direction. Range is per channel, except 4000 A (Rogowski), which the meter applies
// to the whole group.
function normalizeCtGroup(g) {
  g = g || {};
  const sensor = g.sensor === 'rogowski' ? 'rogowski' : 'ct';
  const out = {
    write: g.write !== false,
    sensor,
    mode: MODES.includes(g.mode) ? g.mode : 'single',
    channels: []
  };
  for (let c = 0; c < 3; c++) {
    const ch = (g.channels && g.channels[c]) || {};
    let range = Number(ch.range);
    if (!Number.isInteger(range) || range < 0 || range > 5) range = 0;
    if (sensor === 'rogowski') range = range ? 5 : 0;
    else if (range === 5) range = 0;
    out.channels.push({ range, direction: Number(ch.direction) === 1 ? 1 : 0 });
  }
  return out;
}

function normalizeCt(list) {
  const arr = toArray(list);
  return GROUP_LETTERS.map((_, i) => normalizeCtGroup(arr[i]));
}

// Up to 0.2.x the meter config also held the CT settings. Returns them in the write-settings shape,
// or null when the stored config has none.
function legacyCt(cfg) {
  // Saved by the 0.3.0 editor when it converts an older meter config
  if (cfg && Array.isArray(cfg.legacyCt) && cfg.legacyCt.length) return normalizeCt(cfg.legacyCt);
  const groups = toArray(cfg && cfg.groups);
  const has = groups.some((g) => g && (g.sensor || (g.channels || []).some((c) => c && (c.range !== undefined || c.leg))));
  if (!has) return null;
  return GROUP_LETTERS.map((_, i) => {
    const g = groups[i] || {};
    const three = Number(g.type) === 1 || g.layout === 'three' || (g.layout === 'split' && g.report === 'group');
    return normalizeCtGroup({
      sensor: g.sensor,
      mode: three ? 'three' : 'single',
      channels: (g.channels || []).map((c) => {
        c = c || {};
        // 0.1.x stored one range per group and a leg per channel
        const range = c.range !== undefined ? c.range : c.leg && c.leg !== 'unused' ? g.range : 0;
        return { range, direction: c.direction };
      })
    });
  });
}

// --- Loads -----------------------------------------------------------------------------------------------

// Turns the stored config-node properties into a clean meter model.
//
// The meter config describes loads only. Each group has a layout that decides which channels form a load:
//   single  each channel with a key is its own load
//   split   channels 1+2 are one load (L1 + L2), keyed on channel 1; channel 3 can be its own load
//   three   channels 1-3 are one load (L1 + L2 + L3), keyed on channel 1
// How the meter measures (single-phase or three-phase mode per group) is read from each uplink, not set here.
function normalizeMeter(cfg) {
  cfg = cfg || {};
  const service = normalizeService(cfg.service);
  const groups = defaultGroups();
  const stored = toArray(cfg.groups);
  stored.slice(0, 4).forEach((g, i) => {
    if (!g) return;
    let layout = LAYOUTS.includes(g.layout) ? g.layout : Number(g.type) === 1 ? 'three' : 'single';
    // Without a neutral, only whole-group (three-wire) measurement makes sense.
    if (service === 'delta') layout = 'three';
    groups[i].layout = layout;
    (g.channels || []).slice(0, 3).forEach((c, j) => {
      if (!c) return;
      groups[i].channels[j] = { key: c.key ? String(c.key).trim() : '', label: c.label ? String(c.label).trim() : '' };
    });
  });

  // Fixed by the hardware: V1/V2/V3 are the references for channel 1/2/3 of every group.
  const voltages = [{ leg: 'L1' }, { leg: 'L2' }, { leg: 'L3' }];

  const loads = [];
  const seenKeys = new Set();
  function addLoad(key, label, channels, group) {
    if (!key || seenKeys.has(key) || !channels.length) return;
    seenKeys.add(key);
    const load = { key, label: label || key, role: 'circuit', channels };
    // A load that spans a whole group can use the group values the meter sends in three-phase mode.
    if (group) load.group = group;
    loads.push(load);
  }
  groups.forEach((g, i) => {
    const id = (c) => GROUP_LETTERS[i] + (c + 1);
    const grouped = g.layout === 'split' ? [0, 1] : g.layout === 'three' ? [0, 1, 2] : [];
    if (grouped.length) addLoad(g.channels[0].key, g.channels[0].label, grouped.map(id), i + 1);
    for (let c = 0; c < 3; c++) {
      if (grouped.includes(c)) continue;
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
    legacyCt: legacyCt(cfg),
    applicationName: cfg.applicationName || 'energy_meters',
    tenantName: cfg.tenantName || '',
    location: cfg.location || ''
  };
}

// The leg follows the channel's position in its group.
function channelLeg(channel) {
  return LEGS[channel - 1] || null;
}

// Channels (as "A1" ids) that belong to a load.
function loadChannels(meter) {
  const used = new Map();
  meter.loads.forEach((l) => l.channels.forEach((id) => used.set(id, l.key)));
  return used;
}

module.exports = {
  GROUP_LETTERS,
  LEGS,
  LEG_SUFFIX,
  RANGE_CODES,
  ADDITIVE,
  LAYOUTS,
  MODES,
  SERVICES,
  normalizeService,
  defaultGroups,
  parseChannel,
  parseMembers,
  normalizeMeter,
  normalizeCt,
  normalizeCtGroup,
  legacyCt,
  channelLeg,
  loadChannels
};
