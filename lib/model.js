'use strict';

const GROUP_LETTERS = ['A', 'B', 'C', 'D'];
const LEGS = ['L1', 'L2', 'L3'];
const LEG_SUFFIX = { L1: 'a', L2: 'b', L3: 'c' };

// Milesight CTH01 CT range codes (sent as uint16 LE in 0x67-0x6a)
const RANGE_CODES = { 0: 'none', 1: '100 A', 2: '300 A', 3: '500 A', 4: '1000 A', 5: '4000 A' };

// Quantities that can be summed across channels and signed across loads
const ADDITIVE = ['kw', 'kvar', 'kva', 'a', 'kwh_fwd', 'kwh_rev', 'kvarh_fwd', 'kvarh_rev', 'kvah'];

function defaultGroups() {
  return GROUP_LETTERS.map(() => ({
    sensor: 'none',
    range: 0,
    type: 0,
    channels: [
      { leg: 'unused', direction: 0 },
      { leg: 'unused', direction: 0 },
      { leg: 'unused', direction: 0 }
    ]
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

// Turns the stored config-node properties into a clean meter model.
function normalizeMeter(cfg) {
  cfg = cfg || {};
  const groups = defaultGroups();
  toArray(cfg.groups).slice(0, 4).forEach((g, i) => {
    if (!g) return;
    groups[i].sensor = ['none', 'ct', 'rogowski'].includes(g.sensor) ? g.sensor : 'none';
    groups[i].range = Number.isInteger(Number(g.range)) ? Number(g.range) : 0;
    groups[i].type = Number(g.type) === 1 ? 1 : 0;
    (g.channels || []).slice(0, 3).forEach((c, j) => {
      if (!c) return;
      groups[i].channels[j].leg = [...LEGS, 'unused'].includes(c.leg) ? c.leg : 'unused';
      groups[i].channels[j].direction = Number(c.direction) === 1 ? 1 : 0;
    });
  });

  const voltages = [0, 1, 2].map((i) => {
    const v = toArray(cfg.voltages)[i];
    return { leg: v && LEGS.includes(v.leg) ? v.leg : 'unused' };
  });

  const loads = toArray(cfg.loads)
    .filter((l) => l && l.key)
    .map((l) => ({
      key: String(l.key).trim(),
      label: l.label ? String(l.label) : String(l.key),
      role: l.role || 'circuit',
      channels: normalizeChannels(l.channels)
    }));

  const virtualLoads = toArray(cfg.virtualLoads)
    .filter((l) => l && l.key)
    .map((l) => ({
      key: String(l.key).trim(),
      label: l.label ? String(l.label) : String(l.key),
      role: l.role || 'zone',
      members: parseMembers(l.members)
    }));

  return {
    name: cfg.name || '',
    devEui: String(cfg.devEui || '').trim().toLowerCase(),
    applicationId: String(cfg.applicationId || '').trim(),
    service: cfg.service || 'split-phase',
    groups,
    voltages,
    loads,
    virtualLoads,
    applicationName: cfg.applicationName || 'energy_meters',
    tenantName: cfg.tenantName || '',
    location: cfg.location || ''
  };
}

function channelLeg(meter, group, channel) {
  const g = meter.groups[group - 1];
  const c = g && g.channels[channel - 1];
  return c && LEGS.includes(c.leg) ? c.leg : null;
}

module.exports = {
  GROUP_LETTERS,
  LEGS,
  LEG_SUFFIX,
  RANGE_CODES,
  ADDITIVE,
  defaultGroups,
  parseChannel,
  parseMembers,
  normalizeMeter,
  channelLeg
};
