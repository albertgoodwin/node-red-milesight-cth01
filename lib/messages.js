'use strict';

const { toWideObject } = require('./loads');
const { GROUP_LETTERS, RANGE_CODES, SERVICES } = require('./model');
const { expectedRanges } = require('./encode');

function topicPart(s) {
  return String(s).toLowerCase().trim().replace(/\s+/g, '_').replace(/[+#]/g, '');
}

// Builds one standalone "single meter" message for a released load.
// msg.payload is shaped like a ChirpStack v4 uplink event, with flat meter keys in `object`.
// Routing values are also set as msg properties so a downstream insert can use them directly.
function buildMessage(meter, entry, uplink) {
  const info = (uplink && uplink.deviceInfo) || {};
  const tenantName = meter.tenantName || info.tenantName || '';
  const applicationName = meter.applicationName || 'energy_meters';
  const load = entry.load;

  const tags = {
    parent_meter: meter.name || info.deviceName || meter.devEui,
    load_label: load.label,
    load_virtual: entry.virtual ? 'true' : 'false'
  };
  if (meter.location) tags.device_location = meter.location;

  const payload = {
    time: new Date(entry.ts).toISOString(),
    deviceInfo: {
      tenantName,
      applicationId: info.applicationId || meter.applicationId || undefined,
      applicationName,
      deviceProfileName: 'Milesight CTH01 load',
      deviceName: load.key,
      devEui: meter.devEui,
      tags
    },
    object: toWideObject(entry.reading)
  };

  const msg = {
    topic: [tenantName, applicationName, load.key].map(topicPart).join('/'),
    payload,
    tenant_name: tenantName,
    application_name: applicationName,
    device_name: load.key,
    direction: 'ingress',
    source: 'LoRa',
    cth01: { meter: meter.name, load: load.key, virtual: entry.virtual }
  };
  Object.assign(msg, tags);
  return msg;
}

// Compares a CT settings readback (current_interface1..4) with the configured groups.
function compareCtReadback(meter, readback) {
  const groups = [];
  for (let g = 1; g <= 4; g++) {
    const rb = readback['current_interface' + g];
    if (!rb || !Array.isArray(rb.config)) continue;
    const conf = meter.groups[g - 1];
    const ranges = expectedRanges(conf);
    const expected = conf.channels.map((c, i) => ({ direction: c.direction, range: ranges[i] }));
    const reported = rb.config.map((c) => ({ direction: Number(c.direction), range: Number(c.range) }));
    const match =
      Number(rb.type) === conf.type &&
      expected.every((e, i) => reported[i] && reported[i].direction === e.direction && reported[i].range === e.range);
    const entry = {
      group: GROUP_LETTERS[g - 1],
      match,
      configured: { type: conf.type, sensor: conf.sensor, channels: expected.map(describe) },
      reported: { type: Number(rb.type), channels: reported.map(describe) }
    };
    if (!match && ranges.includes(5)) {
      entry.note = 'Some firmware (seen on v1.1) ignores range 5 (4000 A Rogowski) over LoRaWAN. Set it with Milesight ToolBox over Bluetooth, then read settings again.';
    }
    groups.push(entry);
  }
  return groups;
}

// Compares the wiring readback (0x66) with the service setting.
function compareWiring(meter, readback) {
  if (readback.voltage_interface === undefined) return null;
  const configured = SERVICES[meter.service].wiring;
  const reported = Number(readback.voltage_interface);
  const name = (v) => (v === 1 ? 'three-wire' : 'four-wire');
  return { match: configured === reported, configured: name(configured), reported: name(reported) };
}

function describe(c) {
  return { direction: c.direction === 1 ? 'reverse' : 'forward', range: c.range, rangeLabel: RANGE_CODES[c.range] || 'unknown' };
}

module.exports = { buildMessage, compareCtReadback, compareWiring, topicPart };
