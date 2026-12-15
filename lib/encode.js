'use strict';

const { GROUP_LETTERS, SERVICES, normalizeService } = require('./model');

const READ_COMMANDS = {
  ct: [0xef, 0x01, 0x67, 0xef, 0x01, 0x68, 0xef, 0x01, 0x69, 0xef, 0x01, 0x6a],
  wiring: [0xef, 0x01, 0x66],
  version: [0xef, 0x01, 0xda],
  report: [0xef, 0x01, 0x6c]
};

// 0x67..0x6a: type (0 single-phase, 1 three-phase), then 3 x (direction uint8, range code uint16 LE).
// group: { sensor, mode: 'single' | 'three', channels: [{ range, direction }] }, as normalizeCtGroup returns.
function encodeCtGroup(groupNumber, group) {
  if (!(groupNumber >= 1 && groupNumber <= 4)) throw new Error('group must be 1-4 (A-D)');
  const ranges = expectedRanges(group);
  const bytes = [0x66 + groupNumber, group.mode === 'three' ? 1 : 0];
  for (let c = 0; c < 3; c++) {
    const ch = (group.channels && group.channels[c]) || {};
    bytes.push(ch.direction === 1 ? 1 : 0, ranges[c] & 0xff, (ranges[c] >> 8) & 0xff);
  }
  return bytes;
}

// The range codes the meter should hold for a group. 4000 A (Rogowski) applies to the whole group.
function expectedRanges(group) {
  const chans = (group.channels || []).slice(0, 3);
  while (chans.length < 3) chans.push({ range: 0 });
  if (group.sensor === 'rogowski') {
    const any = chans.some((c) => Number(c.range) > 0);
    return chans.map(() => (any ? 5 : 0));
  }
  return chans.map((c) => Number(c.range) || 0);
}

// 0x66: voltage wiring for the whole meter. 0 = four-wire (with neutral), 1 = three-wire (no neutral).
// (Milesight's user guide labels the same values single-phase / three-phase.)
function encodeWiring(service) {
  const s = SERVICES[normalizeService(service)];
  return [0x66, s.wiring];
}

function encodeRead(items) {
  const bytes = [];
  for (const item of items) {
    if (!READ_COMMANDS[item]) throw new Error('unknown read item: ' + item);
    bytes.push(...READ_COMMANDS[item]);
  }
  return bytes;
}

function groupNumber(letterOrNumber) {
  if (typeof letterOrNumber === 'number') return letterOrNumber;
  const i = GROUP_LETTERS.indexOf(String(letterOrNumber).toUpperCase());
  return i >= 0 ? i + 1 : NaN;
}

function toHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

// ChirpStack v4 MQTT downlink: publish to the returned topic.
// The application ID comes from the meter config, or else from the last uplink seen for the device.
function toDownlink(meter, bytes, options) {
  options = options || {};
  const applicationId = meter.applicationId || options.applicationId;
  if (!applicationId) throw new Error('application ID unknown: wait for an uplink from the meter, or set it in the meter config (Advanced)');
  if (!/^[0-9a-f]{16}$/.test(meter.devEui)) throw new Error('meter has no valid devEui');
  return {
    topic: `application/${applicationId}/device/${meter.devEui}/command/down`,
    payload: {
      devEui: meter.devEui,
      confirmed: !!options.confirmed,
      fPort: Number(options.fPort) || 85,
      data: Buffer.from(bytes).toString('base64')
    }
  };
}

module.exports = { encodeCtGroup, encodeWiring, expectedRanges, encodeRead, groupNumber, toHex, toDownlink, READ_COMMANDS };
