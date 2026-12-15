'use strict';

const { flatten } = require('./flatten');
const { resolveKeys, buildLoadReading, combineReadings } = require('./loads');
const { groupModes } = require('./settings');

// One buffer per meter. Holds the latest value of each field until the loads that need them
// are released, or until the window expires.
class MeterBuffer {
  constructor(windowMs) {
    this.windowMs = windowMs;
    this.reset();
  }

  reset() {
    this.fields = new Map();
    this.started = null;
    this.frames = 0;
    this.released = new Map();
  }

  add(fields, ts, now) {
    if (this.started === null) this.started = now;
    this.frames++;
    for (const [k, v] of Object.entries(fields)) this.fields.set(k, { value: v, ts });
  }

  has(key) {
    return this.fields.has(key);
  }

  values() {
    const out = {};
    for (const [k, f] of this.fields) out[k] = f.value;
    return out;
  }

  latestTs(keys) {
    return keys.reduce((max, k) => Math.max(max, this.fields.get(k).ts), 0);
  }

  expired(now) {
    return this.started !== null && now - this.started >= this.windowMs;
  }
}

function totalLoads(meter) {
  return meter.loads.length + meter.virtualLoads.length;
}

// Releases every load (then virtual load) that is complete and not yet released in this cycle.
function releaseReady(buf, meter, required) {
  const out = [];
  const values = buf.values();

  for (const load of meter.loads) {
    if (buf.released.has(load.key)) continue;
    const keys = resolveKeys(load, required, (k) => buf.has(k));
    if (!keys || !keys.length) continue;
    const entry = { load, virtual: false, reading: buildLoadReading(meter, load, values), ts: buf.latestTs(keys) };
    buf.released.set(load.key, entry);
    out.push(entry);
  }

  // Virtual loads may reference other virtual loads, so repeat until nothing changes.
  let changed = true;
  while (changed) {
    changed = false;
    for (const vload of meter.virtualLoads) {
      if (buf.released.has(vload.key) || !vload.members.length) continue;
      const members = vload.members.map((m) => ({ sign: m.sign, entry: buf.released.get(m.load) }));
      if (members.some((m) => !m.entry)) continue;
      const entry = {
        load: vload,
        virtual: true,
        reading: combineReadings(members.map((m) => ({ sign: m.sign, reading: m.entry.reading }))),
        ts: Math.max(...members.map((m) => m.entry.ts || 0))
      };
      buf.released.set(vload.key, entry);
      out.push(entry);
      changed = true;
    }
  }
  return out;
}

function pendingLoads(buf, meter) {
  return [...meter.loads, ...meter.virtualLoads].filter((l) => !buf.released.has(l.key)).map((l) => l.key);
}

function createState(windowMs) {
  return { buffer: new MeterBuffer(windowMs) };
}

function parseTime(payload, now) {
  const t = payload && payload.time ? Date.parse(payload.time) : NaN;
  return Number.isFinite(t) ? t : now;
}

// Handles one decoded uplink for one meter.
// Returns { releases, readback, history: { releases, incomplete } }.
function ingest(state, meter, payload, options, now) {
  const required = options.required && options.required.length ? options.required : ['kw', 'kwh_fwd'];
  const flat = flatten(payload && payload.object);
  const result = { releases: [], readback: flat.readback, modes: groupModes(flat.fields), history: { releases: [], incomplete: [] }, cycleComplete: false };

  // Stored records (0xED) carry their own timestamps; never mix them with live frames.
  if (options.history !== 'drop') {
    for (const rec of flat.history) {
      const temp = new MeterBuffer(Infinity);
      temp.add(rec.fields, rec.ts || parseTime(payload, now), now);
      result.history.releases.push(...releaseReady(temp, meter, required));
      const missing = pendingLoads(temp, meter);
      if (missing.length) result.history.incomplete.push({ ts: rec.ts, loads: missing });
    }
  }

  if (Object.keys(flat.fields).length) {
    const buf = state.buffer;
    buf.add(flat.fields, parseTime(payload, now), now);
    result.releases = releaseReady(buf, meter, required);
    if (totalLoads(meter) > 0 && buf.released.size >= totalLoads(meter)) {
      buf.reset();
      result.cycleComplete = true;
    }
  }
  return result;
}

// Called when the window runs out. Returns the loads that never completed.
function expire(state, meter) {
  const buf = state.buffer;
  const incomplete = buf.started === null ? [] : pendingLoads(buf, meter);
  const frames = buf.frames;
  buf.reset();
  return { incomplete, frames };
}

module.exports = { MeterBuffer, createState, ingest, expire, releaseReady };
