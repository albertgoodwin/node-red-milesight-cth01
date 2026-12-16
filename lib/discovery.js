'use strict';

// Remembers CTH01 devices seen in uplinks, so the editor can offer them as a pick list.
const seen = new Map();
const MAX = 200;

// Optional persistence: a Node-RED context (normally global) that survives restarts when Node-RED has a
// file-backed context store. Everything below is kept in memory and copied there on each change.
const STORE_KEY = 'cth01_meters';
let store = null;

function save() {
  if (!store) return;
  try {
    const answersObj = {};
    for (const [k, m] of answers) answersObj[k] = Object.fromEntries(m);
    store.set(STORE_KEY, {
      version: 1,
      seen: [...seen.values()],
      settings: Object.fromEntries(settings),
      snapshots: Object.fromEntries(snapshots),
      answers: answersObj
    });
  } catch (err) {
    // A failing context store must never stop uplink processing.
  }
}

// Called by every node that uses discovery. The first call loads what an earlier run saved.
function useStore(ctx) {
  if (!ctx || typeof ctx.get !== 'function' || typeof ctx.set !== 'function' || store === ctx) return;
  store = ctx;
  let saved = null;
  try {
    saved = ctx.get(STORE_KEY);
  } catch (err) {
    saved = null;
  }
  if (!saved || saved.version !== 1) return;
  for (const rec of saved.seen || []) if (rec && rec.devEui && !seen.has(rec.devEui)) seen.set(rec.devEui, rec);
  for (const [k, v] of Object.entries(saved.settings || {})) if (!settings.has(k)) settings.set(k, v);
  for (const [k, v] of Object.entries(saved.snapshots || {})) if (!snapshots.has(k)) snapshots.set(k, v);
  for (const [k, v] of Object.entries(saved.answers || {})) if (!answers.has(k)) answers.set(k, new Map(Object.entries(v)));
}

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
  save();
}

// The latest settings reply per device, for the write-settings editor's "copy from meter" button.
const settings = new Map();

function recordSettings(devEui, value) {
  const key = String(devEui || '').toLowerCase();
  const prev = settings.get(key) || {};
  const groups = Object.assign({}, prev.groups, value.groups);
  settings.set(key, { groups, wiring: value.wiring || prev.wiring || null, at: new Date().toISOString() });
  save();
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
  save();
}

// When each read query was last answered, per meter, so the settings node can re-send what went missing.
const answers = new Map();

function recordAnswers(devEui, ids, at) {
  const key = String(devEui || '').toLowerCase();
  const m = answers.get(key) || new Map();
  const t = at || Date.now();
  for (const id of ids || []) m.set(id, t);
  answers.set(key, m);
  save();
}

// After a write the meter may hold something else, so those answers no longer prove anything.
function forgetAnswers(devEui, ids) {
  const m = answers.get(String(devEui || '').toLowerCase());
  if (!m) return;
  for (const id of ids || []) m.delete(id);
  save();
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
  store = null;
}

module.exports = { record, list, get, clear, recordSettings, getSettings, recordSnapshot, getSnapshot, recordAnswers, answeredSince, forgetAnswers, useStore };
