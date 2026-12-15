'use strict';

const { GROUP_LETTERS } = require('./model');

const READ_COMMANDS = {
  ct: [0xef, 0x01, 0x67, 0xef, 0x01, 0x68, 0xef, 0x01, 0x69, 0xef, 0x01, 0x6a],
  version: [0xef, 0x01, 0xda],
  report: [0xef, 0x01, 0x6c]
};

// 0x67..0x6a: type (0 one-phase, 1 three-phase), then 3 x (direction uint8, range code uint16 LE).
// Channels whose leg is "unused" are written with range 0 (none).
function encodeCtGroup(groupNumber, group) {
  if (!(groupNumber >= 1 && groupNumber <= 4)) throw new Error('group must be 1-4 (A-D)');
  const bytes = [0x66 + groupNumber, group.type === 1 ? 1 : 0];
  for (let c = 0; c < 3; c++) {
    const ch = (group.channels && group.channels[c]) || {};
    const range = ch.leg && ch.leg !== 'unused' ? Number(group.range) || 0 : 0;
    bytes.push(ch.direction === 1 ? 1 : 0, range & 0xff, (range >> 8) & 0xff);
  }
  return bytes;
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
function toDownlink(meter, bytes, options) {
  options = options || {};
  if (!meter.applicationId) throw new Error('meter has no ChirpStack application ID');
  if (!/^[0-9a-f]{16}$/.test(meter.devEui)) throw new Error('meter has no valid devEui');
  return {
    topic: `application/${meter.applicationId}/device/${meter.devEui}/command/down`,
    payload: {
      devEui: meter.devEui,
      confirmed: !!options.confirmed,
      fPort: Number(options.fPort) || 85,
      data: Buffer.from(bytes).toString('base64')
    }
  };
}

module.exports = { encodeCtGroup, encodeRead, groupNumber, toHex, toDownlink, READ_COMMANDS };
