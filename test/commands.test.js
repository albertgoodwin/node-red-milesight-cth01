'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeSettings, encodeSettings, encodeCommand, encodeQuery, parseSettingsReply, COMMANDS, QUERYABLE
} = require('../lib/commands');
const { toHex } = require('../lib/encode');
const { flatten } = require('../lib/flatten');

// Milesight's official decoder, loaded as-is
const source = fs.readFileSync(path.join(__dirname, '..', '..', 'chirpstack_codec', 'Milesight_CTH01.js'), 'utf8');
const decode = new Function(source + '\nreturn milesightDeviceDecode;')();
const roundTrip = (hex) => parseSettingsReply(decode(Array.from(Buffer.from(hex, 'hex'))));

const only = (settings, section, item) => {
  const hits = encodeSettings(settings).filter((e) => e.section === section && (!item || e.item === item));
  return hits.map((e) => toHex(e.bytes));
};

// --- guide examples ------------------------------------------------------------------------------------

test('reporting interval and report items', () => {
  assert.deepEqual(only({ reporting: { include: true, interval: 20 } }, 'reporting', 'interval'), ['61011400']);
  const items = {};
  for (const k of Object.keys(normalizeSettings({}).reporting.items)) items[k] = false;
  items.temperature = true;
  items.unbalance = true;
  assert.deepEqual(only({ reporting: { include: true, items } }, 'reporting', 'items'), ['6c0140']);
  assert.deepEqual(only({ reporting: { include: true } }, 'reporting', 'items'), ['6cff7f']);
});

test('bluetooth name', () => {
  assert.deepEqual(only({ device: { include: true, bluetoothName: 'Milesight' } }, 'device'), ['64094d696c657369676874']);
  assert.throws(() => encodeSettings({ device: { include: true, bluetoothName: '' } }));
  assert.equal(normalizeSettings({ device: { bluetoothName: 'abcdefghijklmnopqé' } }).device.bluetoothName, 'abcdefghijklm');
});

test('time zone, daylight saving and monthly summary', () => {
  assert.deepEqual(only({ time: { include: true, timezone: -240 } }, 'time', 'timezone'), ['c710ff']);
  const dst = {
    enable: true,
    bias: 60,
    start: { month: 3, week: 5, weekday: 7, minute: 60 },
    end: { month: 10, week: 5, weekday: 7, minute: 60 }
  };
  assert.deepEqual(only({ time: { include: true, dst } }, 'time', 'dst'), ['c6013c03573c000a573c00']);
  assert.deepEqual(only({ time: { include: true, monthly: { day: 15, hour: 9, minute: 0 } } }, 'time', 'monthly'), ['6d0f0900']);
});

test('temperature calibration', () => {
  const s = { calibration: { include: true, temperature: { enable: true, value: -0.3 } } };
  assert.deepEqual(only(s, 'calibration'), ['6b01e2ff']);
});

test('alarm thresholds', () => {
  const current = Array.from({ length: 12 }, () => ({}));
  current[4] = { enable: true, condition: 2, min: 0, max: 888 };
  current[8] = { enable: true, condition: 3, min: 1, max: 300 };
  current[10] = { enable: true, condition: 4, min: 222, max: 666 };
  const alarms = {
    include: true,
    temperature: { enable: true, condition: 2, min: 0, max: 25 },
    current,
    global: { interval: 10, times: 2, dismiss: false }
  };
  const hex = (item) => only({ alarms }, 'alarms', item)[0];
  assert.equal(hex('temperature'), '7601020000c409');
  assert.equal(hex('current5'), '7704010200007803');
  assert.equal(hex('current9'), '7708010301002c01');
  assert.equal(hex('current11'), '770a0104de009a02');
  assert.equal(hex('global'), '7c0a00020000');
});

test('alarms emit every channel entry', () => {
  const list = encodeSettings({ alarms: { include: true } });
  const count = (prefix) => list.filter((e) => e.item.startsWith(prefix)).length;
  assert.equal(count('current'), 12);
  assert.equal(count('voltage'), 3);
  assert.equal(count('thdi'), 12);
  assert.equal(count('thdv'), 3);
  assert.equal(list.length, 1 + 12 + 3 + 12 + 3 + 1 + 1);
  assert.equal(toHex(list.find((e) => e.item === 'thdi1').bytes), '7900000200006400');
  assert.equal(toHex(list.find((e) => e.item === 'unbalance').bytes), '7b000200006400');
});

test('current interface groups', () => {
  const ct = {
    include: true,
    groups: [
      { write: false },
      {
        write: true,
        sensor: 'ct',
        mode: 'three',
        channels: [{ range: 4, direction: 1 }, { range: 2, direction: 1 }, { range: 1, direction: 0 }]
      }
    ]
  };
  const list = encodeSettings({ ct });
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((e) => e.item), ['B', 'C', 'D']);
  assert.equal(toHex(list[0].bytes), '6801010400010200000100');
  assert.equal(only({ ct: { include: true, groups: [{ write: false }, { write: false }, { write: false }, { write: false }] } }, 'ct').length, 0);
});

test('wiring and storage', () => {
  assert.deepEqual(only({ wiring: { include: true, value: 'three-wire' } }, 'wiring'), ['6601']);
  assert.deepEqual(only({ wiring: { include: true } }, 'wiring'), ['6600']);
  const s = { storage: { include: true, storage: true, retransmission: true, retransmissionInterval: 600, retrievalInterval: 120 } };
  assert.deepEqual(only(s, 'storage'), ['c50001', 'c50101', 'c5025802', 'c5037800']);
});

// --- normalize -----------------------------------------------------------------------------------------

test('defaults, include flags and clamping', () => {
  const d = normalizeSettings();
  for (const key of ['ct', 'wiring', 'reporting', 'storage', 'time', 'calibration', 'alarms', 'device']) {
    assert.equal(d[key].include, false, key);
  }
  assert.equal(d.reporting.interval, 10);
  assert.equal(d.storage.retransmissionInterval, 600);
  assert.equal(d.storage.retrievalInterval, 120);
  assert.equal(d.ct.groups.length, 4);
  assert.deepEqual(encodeSettings({}), []);

  const c = normalizeSettings({
    reporting: { interval: 5000 },
    storage: { retransmissionInterval: 5, retrievalInterval: 99999 },
    time: { dst: { bias: 500, start: { month: 13, week: 9, weekday: 0, minute: 5000 } }, monthly: { day: 31, hour: 30, minute: 99 } },
    calibration: { temperature: { value: 500 } },
    alarms: { temperature: { min: -90, max: 500, condition: 9 }, thdi: [{ max: 500 }], unbalance: { max: 0 }, global: { interval: 0, times: 5000 } }
  });
  assert.equal(c.reporting.interval, 1440);
  assert.equal(c.storage.retransmissionInterval, 120);
  assert.equal(c.storage.retrievalInterval, 1200);
  assert.equal(c.time.dst.bias, 120);
  assert.deepEqual(c.time.dst.start, { month: 12, week: 5, weekday: 1, minute: 1439 });
  assert.deepEqual(c.time.monthly, { day: 28, hour: 23, minute: 59 });
  assert.equal(c.calibration.temperature.value, 120);
  assert.equal(c.alarms.temperature.min, -20);
  assert.equal(c.alarms.temperature.max, 100);
  assert.equal(c.alarms.temperature.condition, 4);
  assert.equal(c.alarms.thdi[0].max, 100);
  assert.equal(c.alarms.unbalance.max, 1);
  assert.equal(c.alarms.global.interval, 1);
  assert.equal(c.alarms.global.times, 1000);
  assert.equal(normalizeSettings(c).reporting.interval, 1440);
});

test('only included sections are encoded', () => {
  const list = encodeSettings({ wiring: { include: true }, reporting: { include: false }, device: { include: false, bluetoothName: 'x' } });
  assert.deepEqual(list.map((e) => e.section), ['wiring']);
});

// --- one-off commands ----------------------------------------------------------------------------------

test('encodeCommand', () => {
  assert.equal(toHex(encodeCommand('reboot')), 'be');
  assert.equal(toHex(encodeCommand('rejoin')), 'b6');
  assert.equal(toHex(encodeCommand('report')), 'b9');
  assert.equal(toHex(encodeCommand('sync-time')), 'b8');
  assert.equal(toHex(encodeCommand('clear-energy', { channel: 0 })), '5f00');
  assert.equal(toHex(encodeCommand('clear-energy', { channel: 12 })), '5f0c');
  assert.equal(toHex(encodeCommand('clear-history', { type: 2 })), '5e02');
  assert.equal(toHex(encodeCommand('history-point', { type: 1, time: 1700000000 })), '5b0100f15365');
  assert.throws(() => encodeCommand('clear-energy', { channel: 13 }));
  assert.throws(() => encodeCommand('clear-history', { type: 4 }));
  assert.throws(() => encodeCommand('history-range', { type: 0, start: 10, end: 5 }));
  assert.throws(() => encodeCommand('nope'));
  assert.equal(COMMANDS['clear-energy'].destructive, true);
  assert.equal(COMMANDS['clear-history'].destructive, true);
  assert.equal(COMMANDS.reboot.destructive, false);
});

test('history time bytes are little-endian', () => {
  assert.equal(toHex(encodeCommand('history-point', { type: 1, time: 0x65536c00 })), '5b01006c5365');
  assert.equal(toHex(encodeCommand('history-range', { type: 0, start: 1, end: 0x01020304 })), '5c000100000004030201');
});

test('read-all and queries', () => {
  assert.equal(toHex(encodeQuery([0x61, '66', 0x6c])), 'ef0161ef0166ef016c');
  assert.equal(toHex(encodeQuery(['c503'])), 'ef02c503');
  assert.equal(toHex(encodeQuery(['7704'])), 'ef027704');
  assert.equal(toHex(encodeQuery(['67', '68', '69', '6a'])), 'ef0167ef0168ef0169ef016a');
  assert.throws(() => encodeQuery(['00']));
  assert.throws(() => encodeQuery(['c5']));
  assert.throws(() => encodeQuery(['780f']));
  assert.ok(QUERYABLE.includes(0x61));
});

// --- parse (through the real decoder) ------------------------------------------------------------------

test('parse: reply to a settings dump', () => {
  const hex = [
    '61010a00', '6601', '6c0140', 'c50001', 'c50101', 'c5025802', 'c5037800', 'c7f4fe',
    'c6013c03573c000a573c00', '6d0f0900', '6b01e2ff', '64094d696c657369676874'
  ].join('');
  const { settings, acks } = roundTrip(hex);
  assert.deepEqual(acks, []);
  assert.equal(settings.reporting.interval, 10);
  assert.equal(settings.wiring.value, 'three-wire');
  assert.equal(settings.reporting.items.temperature, true);
  assert.equal(settings.reporting.items.unbalance, true);
  assert.equal(settings.reporting.items.current, false);
  assert.deepEqual(settings.storage, {
    include: true, storage: true, retransmission: true, retransmissionInterval: 600, retrievalInterval: 120
  });
  assert.equal(settings.time.timezone, -268);
  assert.deepEqual(settings.time.dst, {
    enable: true,
    bias: 60,
    start: { month: 3, week: 5, weekday: 7, minute: 60 },
    end: { month: 10, week: 5, weekday: 7, minute: 60 }
  });
  assert.deepEqual(settings.time.monthly, { day: 15, hour: 9, minute: 0 });
  assert.deepEqual(settings.calibration.temperature, { enable: true, value: -0.3 });
  assert.equal(settings.device.bluetoothName, 'Milesight');
});

test('parse: settings written by encodeSettings come back unchanged', () => {
  const input = normalizeSettings({
    ct: {
      include: true,
      groups: [
        { sensor: 'rogowski', mode: 'single', channels: [{ range: 5 }, { range: 5 }, { range: 5 }] },
        { sensor: 'ct', mode: 'three', channels: [{ range: 2, direction: 1 }, { range: 2 }, { range: 1 }] },
        {}, {}
      ]
    },
    alarms: {
      include: true,
      temperature: { enable: true, condition: 3, min: 10, max: 30 },
      current: [{ enable: true, condition: 2, min: 0, max: 888 }],
      voltage: [{}, { enable: true, condition: 1, min: 100, max: 0 }],
      thdi: [{ enable: true, max: 15 }],
      thdv: [{}, {}, { enable: true, max: 8 }],
      unbalance: { enable: true, max: 5 },
      global: { interval: 15, times: 7, dismiss: true }
    },
    reporting: { include: true, interval: 20 }
  });
  const hex = encodeSettings(input).map((e) => toHex(e.bytes)).join('');
  const { settings } = roundTrip(hex);

  assert.deepEqual(settings.ct.groups[0], input.ct.groups[0]);
  assert.deepEqual(settings.ct.groups[1], input.ct.groups[1]);
  assert.equal(settings.ct.groups.length, 4);
  assert.deepEqual(settings.alarms.temperature, input.alarms.temperature);
  assert.deepEqual(settings.alarms.current, input.alarms.current.map((a) => ({
    enable: a.enable, condition: a.enable ? a.condition : 0, min: a.min, max: a.max
  })));
  assert.deepEqual(settings.alarms.voltage[1], input.alarms.voltage[1]);
  assert.equal(settings.alarms.thdi[0].max, 15);
  assert.equal(settings.alarms.thdi[0].enable, true);
  assert.equal(settings.alarms.thdv[2].max, 8);
  assert.deepEqual(settings.alarms.unbalance, { enable: true, max: 5 });
  assert.deepEqual(settings.alarms.global, { interval: 15, times: 7, dismiss: true });
  assert.equal(settings.reporting.interval, 20);

  // and the parsed result is itself a valid settings object
  const again = normalizeSettings(Object.assign({}, settings, { ct: { include: true, groups: settings.ct.groups.map((g) => g || {}) } }));
  assert.equal(again.alarms.global.times, 7);
});

test('parse: 0xef acknowledgements', () => {
  const r = roundTrip('ef0161ef5166ef7277');
  assert.equal(r.acks.length, 3);
  assert.deepEqual(r.acks[0], { command: '61', name: 'reporting_interval', result: 0, ok: true, text: 'success' });
  assert.equal(r.acks[1].result, 5);
  assert.equal(r.acks[1].ok, false);
  assert.equal(r.acks[1].text, 'error write params');
  assert.equal(r.acks[2].result, 7);
  assert.equal(r.acks[2].text, 'error write');
});

test('parse: acknowledgement of channel and sub-command ids', () => {
  const r = roundTrip('ef02c503ef027704');
  assert.deepEqual(r.acks.map((a) => a.command), ['c503', '7704']);
  assert.equal(r.acks[0].name, 'data_storage_settings.retrieval_interval');
  assert.equal(r.acks[1].name, 'current_alarm_settings.4');
});

test('parse: empty or unrelated objects', () => {
  assert.deepEqual(parseSettingsReply(null), { settings: {}, acks: [] });
  assert.deepEqual(parseSettingsReply({ temperature: 21 }), { settings: {}, acks: [] });
});

test('flatten collects config and ack keys into readback', () => {
  const object = decode(Array.from(Buffer.from('61010a00c7f4fe6b01e2ff7c0a00020000ef0161', 'hex')));
  const { readback } = flatten(object);
  for (const key of ['reporting_interval', 'time_zone', 'temperature_calibration_settings', 'alarm_global_settings', 'ans']) {
    assert.ok(key in readback, key);
  }
});

test('answeredQueries maps a decoded reply back to its read queries', () => {
  const { answeredQueries } = require('../lib/commands');
  const ids = answeredQueries({
    current_interface1: { type: 0, config: [] }, version: {}, time_zone: -300,
    current_alarm_settings: [{ channel: 0 }, { channel: 11 }], thdv_alarm_settings: [{ channel: 2 }],
    data_storage_settings: { retransmission_enable: 1, retrieval_interval: 600 }
  });
  assert.deepEqual(ids.sort(), ['67', '7700', '770b', 'c501', 'c503', 'c7', 'da', '7a02'].sort());
  assert.deepEqual(answeredQueries(null), []);
});

test('audit fixes: ack code 10 has a name; 0x60 and 0x63 are not queryable', () => {
  const { ACK_TEXT, encodeQuery } = require('../lib/commands');
  assert.equal(ACK_TEXT[10], 'association error');
  assert.throws(() => encodeQuery([0x60]), /not queryable/);
  assert.throws(() => encodeQuery([0x63]), /not queryable/);
});

test('reporting interval and items can be written separately', () => {
  const { encodeSettings: enc } = require('../lib/commands');
  const keys = (s) => enc(s).map((e) => e.item);
  assert.deepEqual(keys({ reporting: { include: true, sendItems: false, interval: 5 } }), ['interval']);
  assert.deepEqual(keys({ reporting: { include: true, sendInterval: false } }), ['items']);
  assert.deepEqual(keys({ reporting: { include: true } }), ['interval', 'items']);
});

test('confirmQuery maps write entries to the read query that confirms them', () => {
  const { confirmQuery } = require('../lib/commands');
  assert.equal(confirmQuery({ section: 'ct', item: 'A' }), '67');
  assert.equal(confirmQuery({ section: 'ct', item: 'D' }), '6a');
  assert.equal(confirmQuery({ section: 'alarms', item: 'current12' }), '770b');
  assert.equal(confirmQuery({ section: 'alarms', item: 'thdv3' }), '7a02');
  assert.equal(confirmQuery({ section: 'reporting', item: 'items' }), '6c');
  for (const [section, item] of [['reporting', 'interval'], ['time', 'dst'], ['storage', 'storage'], ['device', 'bluetoothName']]) {
    assert.equal(confirmQuery({ section, item }), null, section + '.' + item);
  }
});

test('diffSettings sends only what differs from a fresh snapshot', () => {
  const { diffSettings } = require('../lib/commands');
  const items = {};
  for (const k of Object.keys(normalizeSettings({}).reporting.items)) items[k] = false;
  const want = {
    reporting: { include: true, interval: 10, items: Object.assign({}, items, { voltage: true, pf: true }) },
    time: { include: true, timezone: -300 },
    alarms: { include: true }
  };
  const snapshot = {
    reporting: { include: true, items: Object.assign({}, items, { pf: true }) },
    time: { include: true, timezone: -300, monthly: { day: 1, hour: 0, minute: 0 } },
    alarms: { current: [{ enable: false, condition: 0, min: 0, max: 0 }] }
  };
  const key = (l) => l.map((e) => e.section + '.' + e.item);
  const fresh = new Set(['6c', 'c7', '6d', '7700']);
  const d = diffSettings(want, snapshot, fresh);
  assert.deepEqual(key(d.same).sort(), ['alarms.current1', 'time.monthly', 'time.timezone']);
  assert.ok(key(d.send).includes('reporting.items'), 'changed items are sent');
  assert.ok(key(d.send).includes('reporting.interval') && key(d.unknown).includes('reporting.interval'), 'unreported interval is always sent');
  assert.ok(key(d.unknown).includes('alarms.current2'), 'channel never answered is sent');
  // a stale answer is not trusted
  const stale = diffSettings(want, snapshot, new Set());
  assert.equal(stale.same.length, 0);
  assert.equal(stale.send.length, encodeSettings(want).length);
});
