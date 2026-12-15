'use strict';

// Remembers CTH01 devices seen in uplinks, so the editor can offer them as a pick list.
const seen = new Map();
const MAX = 200;

function record(uplink) {
  const info = uplink && uplink.deviceInfo;
  if (!info || !info.devEui) return;
  const devEui = String(info.devEui).toLowerCase();
  seen.delete(devEui);
  seen.set(devEui, {
    devEui,
    deviceName: info.deviceName || '',
    applicationId: info.applicationId || '',
    applicationName: info.applicationName || '',
    tenantName: info.tenantName || '',
    lastSeen: new Date().toISOString()
  });
  if (seen.size > MAX) seen.delete(seen.keys().next().value);
}

// The latest settings reply per device, for the write-settings editor's "copy from meter" button.
const settings = new Map();

function recordSettings(devEui, value) {
  const key = String(devEui || '').toLowerCase();
  const prev = settings.get(key) || {};
  const groups = Object.assign({}, prev.groups, value.groups);
  settings.set(key, { groups, wiring: value.wiring || prev.wiring || null, at: new Date().toISOString() });
}

function getSettings(devEui) {
  return settings.get(String(devEui || '').toLowerCase()) || null;
}

// The merged snapshot of everything the meter has reported, in the shape of normalizeSettings (partial).
const snapshots = new Map();

function merge(target, src) {
  for (const [k, v] of Object.entries(src)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      const cur = Array.isArray(target[k]) ? target[k] : [];
      v.forEach((item, i) => {
        if (item === null || item === undefined) return;
        if (item && typeof item === 'object') {
          cur[i] = merge(cur[i] && typeof cur[i] === 'object' ? cur[i] : Array.isArray(item) ? [] : {}, item);
        } else {
          cur[i] = item;
        }
      });
      target[k] = cur;
    } else if (typeof v === 'object') {
      target[k] = merge(target[k] && typeof target[k] === 'object' && !Array.isArray(target[k]) ? target[k] : {}, v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

function recordSnapshot(devEui, partial) {
  const key = String(devEui || '').toLowerCase();
  const prev = snapshots.get(key) || { at: null, settings: {} };
  merge(prev.settings, JSON.parse(JSON.stringify(partial || {})));
  prev.at = new Date().toISOString();
  snapshots.set(key, prev);
}

// When each read query was last answered, per meter, so the settings node can re-send what went missing.
const answers = new Map();

function recordAnswers(devEui, ids, at) {
  const key = String(devEui || '').toLowerCase();
  const m = answers.get(key) || new Map();
  const t = at || Date.now();
  for (const id of ids || []) m.set(id, t);
  answers.set(key, m);
}

function answeredSince(devEui, since) {
  const m = answers.get(String(devEui || '').toLowerCase());
  const out = new Set();
  if (m) for (const [id, t] of m) if (t >= since) out.add(id);
  return out;
}

function getSnapshot(devEui) {
  return snapshots.get(String(devEui || '').toLowerCase()) || null;
}

function list() {
  return [...seen.values()].reverse();
}

function get(devEui) {
  return seen.get(String(devEui || '').toLowerCase()) || null;
}

function clear() {
  seen.clear();
  settings.clear();
  snapshots.clear();
  answers.clear();
}

module.exports = { record, list, get, clear, recordSettings, getSettings, recordSnapshot, getSnapshot, recordAnswers, answeredSince };
