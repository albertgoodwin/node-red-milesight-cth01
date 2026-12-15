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

function list() {
  return [...seen.values()].reverse();
}

function get(devEui) {
  return seen.get(String(devEui || '').toLowerCase()) || null;
}

function clear() {
  seen.clear();
}

module.exports = { record, list, get, clear };
