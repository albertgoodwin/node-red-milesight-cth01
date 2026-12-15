'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const uplink = require('./fixtures/uplink-split-phase.json');
const { exampleMeter, clone } = require('./helpers');
const { flatten } = require('../lib/flatten');
const engine = require('../lib/engine');
const { buildMessage, compareCtReadback } = require('../lib/messages');
const { encodeCtGroup, encodeRead, toDownlink, toHex } = require('../lib/encode');
const { normalizeMeter } = require('../lib/model');

const close = (actual, expected, msg) => assert.ok(Math.abs(actual - expected) < 1e-9, `${msg}: ${actual} != ${expected}`);
const T0 = 1_000_000;

test('flatten maps decoder item pairs to groups A-D', () => {
  const { fields } = flatten(uplink.object);
  assert.equal(fields['g1.ch1.kw'], 2.655); // A
  assert.equal(fields['g2.ch2.kw'], 0.732); // B
  assert.equal(fields['g3.ch1.kw'], 0.332); // C (active_power2.group1)
  assert.equal(fields['g4.ch1.kw'], 0); // D (active_power2.group2)
  assert.equal(fields['g2.ch1.kwh_fwd'], 1.42);
  assert.equal(fields['g3.ch2.pf'], 1);
  assert.equal(fields['g1.ch2.pf'], 0.97);
});

test('one complete uplink releases every load and the virtual zone', () => {
  const meter = exampleMeter();
  const state = engine.createState(60000);
  const r = engine.ingest(state, meter, uplink, {}, T0);
  assert.deepEqual(r.releases.map((e) => e.load.key), ['site_main', 'site_sub1', 'site_sub2', 'site_load_d', 'site_zone3']);
  assert.equal(r.cycleComplete, true);

  const zone = r.releases.find((e) => e.load.key === 'site_zone3');
  close(zone.reading.legs.L1.kw, 2.655 - 0.545 - 0.332, 'zone L1 kW');
  close(zone.reading.legs.L2.kw, 1.094 - 0.732 - 0.238, 'zone L2 kW');
  assert.equal(zone.virtual, true);
});

test('released message is a single meter for the energy workflow', () => {
  const meter = exampleMeter({ applicationName: 'energy_meters', location: 'Building 1' });
  const r = engine.ingest(engine.createState(60000), meter, uplink, {}, T0);
  const msg = buildMessage(meter, r.releases[0], uplink);

  assert.equal(msg.device_name, 'site_main');
  assert.equal(msg.application_name, 'energy_meters');
  assert.equal(msg.tenant_name, 'Example Tenant');
  assert.equal(msg.source, 'LoRa');
  assert.equal(msg.direction, 'ingress');
  assert.equal(msg.topic, 'example_tenant/energy_meters/site_main');
  assert.equal(msg.payload.deviceInfo.deviceName, 'site_main');
  assert.equal(msg.payload.deviceInfo.tags.device_location, 'Building 1');
  assert.equal(msg.payload.time, uplink.time.replace('+00:00', 'Z'));

  const o = msg.payload.object;
  assert.equal(o.act_power_a, 2.655);
  assert.equal(o.act_power_b, 1.094);
  close(o.act_power_total, 3.749, 'total kW');
  assert.equal(o.pf_a, 1);
  assert.equal(o.act_energy_b, 0.112);
  assert.equal(o.act_power_c, undefined);
});

test('split uplinks are buffered until a load is complete', () => {
  const meter = exampleMeter();
  const state = engine.createState(60000);
  const power = clone(uplink);
  delete power.object.forward_active_energy1;
  delete power.object.forward_active_energy2;
  const energy = clone(uplink);
  delete energy.object.active_power1;
  delete energy.object.active_power2;
  delete energy.object.power_factor;

  const first = engine.ingest(state, meter, power, {}, T0);
  assert.equal(first.releases.length, 0);
  assert.equal(state.buffer.frames, 1);

  const second = engine.ingest(state, meter, energy, {}, T0 + 5000);
  assert.equal(second.releases.length, 5);
  assert.equal(second.cycleComplete, true);
  assert.equal(state.buffer.started, null, 'buffer resets after a full cycle');
});

test('a load missing its channels is reported when the window expires', () => {
  const meter = exampleMeter();
  const state = engine.createState(60000);
  const partial = clone(uplink);
  delete partial.object.active_power2; // groups C and D
  const r = engine.ingest(state, meter, partial, {}, T0);
  assert.deepEqual(r.releases.map((e) => e.load.key), ['site_main', 'site_sub1']);
  const ex = engine.expire(state, meter);
  assert.deepEqual(ex.incomplete, ['site_sub2', 'site_load_d', 'site_zone3']);
});

test('history records release separately with their own timestamps', () => {
  const meter = exampleMeter();
  const state = engine.createState(60000);
  const rec = clone(uplink.object);
  rec.timestamp = 1765400000;
  const withHistory = { time: uplink.time, deviceInfo: uplink.deviceInfo, object: { history: [rec] } };
  const r = engine.ingest(state, meter, withHistory, {}, T0);
  assert.equal(r.releases.length, 0);
  assert.equal(r.history.releases.length, 5);
  assert.equal(r.history.releases[0].ts, 1765400000 * 1000);
  assert.equal(state.buffer.started, null, 'live buffer untouched');
});

test('error strings from the decoder are ignored', () => {
  const bad = clone(uplink.object);
  bad.active_power1.group1.chan1 = 'error';
  const { fields } = flatten(bad);
  assert.equal(fields['g1.ch1.kw'], undefined);
});

test('CT group downlink bytes match the CTH01 layout', () => {
  const meter = exampleMeter();
  // 4000 A applies to the whole group, so a Rogowski group is written with code 5 on every channel
  assert.equal(toHex(encodeCtGroup(1, meter.groups[0])), '6700000500000500000500');
  assert.equal(toHex(encodeCtGroup(2, meter.groups[1])), '6800000200000200000000');
  assert.equal(toHex(encodeCtGroup(4, meter.groups[3])), '6a00000100000100000000');
  assert.equal(toHex(encodeRead(['ct'])), 'ef0167ef0168ef0169ef016a');
  assert.equal(toHex(encodeRead(['version', 'report'])), 'ef01daef016c');
});

test('downlink targets the ChirpStack v4 MQTT command topic', () => {
  const meter = exampleMeter();
  const dl = toDownlink(meter, encodeRead(['ct']), {});
  assert.equal(dl.topic, 'application/00000000-0000-4000-8000-000000000001/device/24e1240000000001/command/down');
  assert.deepEqual(dl.payload, { devEui: '24e1240000000001', confirmed: false, fPort: 85, data: Buffer.from('ef0167ef0168ef0169ef016a', 'hex').toString('base64') });
  assert.throws(() => toDownlink(normalizeMeter({ devEui: '24e1240000000001' }), [0xef]), /application ID/);
  const fromUplink = toDownlink(normalizeMeter({ devEui: '24e1240000000001' }), [0xef], { applicationId: 'abc' });
  assert.equal(fromUplink.topic, 'application/abc/device/24e1240000000001/command/down');
});

test('settings readback is compared with the config', () => {
  const meter = exampleMeter();
  const rb = {
    current_interface1: { type: 0, config: [{ direction: 0, range: 4 }, { direction: 0, range: 4 }, { direction: 0, range: 4 }] },
    current_interface2: { type: 0, config: [{ direction: 0, range: 2 }, { direction: 0, range: 2 }, { direction: 0, range: 0 }] }
  };
  const r = compareCtReadback(meter, rb);
  assert.equal(r[0].group, 'A');
  assert.equal(r[0].match, false);
  assert.match(r[0].note, /ToolBox/);
  assert.equal(r[1].match, true);
});

test('readback frames are routed apart from readings', () => {
  const meter = exampleMeter();
  const frame = {
    time: uplink.time,
    deviceInfo: uplink.deviceInfo,
    object: { current_interface1: { type: 0, config: [] }, version: { hardware_version: 'v1.1' } }
  };
  const r = engine.ingest(engine.createState(60000), meter, frame, {}, T0);
  assert.deepEqual(Object.keys(r.readback).sort(), ['current_interface1', 'version']);
  assert.equal(r.releases.length, 0);
});

test('virtual loads can reference other virtual loads', () => {
  const meter = exampleMeter({
    virtualLoads: [
      { key: 'outer', members: '+ site_zone3 - site_load_d' },
      { key: 'site_zone3', members: '+ site_main - site_sub1 - site_sub2' }
    ]
  });
  const r = engine.ingest(engine.createState(60000), meter, uplink, {}, T0);
  const outer = r.releases.find((e) => e.load.key === 'outer');
  close(outer.reading.legs.L1.kw, 2.655 - 0.545 - 0.332 - 0, 'outer L1');
});

test('single-phase layout: a key per channel, ranges may differ', () => {
  const meter = exampleMeter({
    groups: [
      { sensor: 'ct', layout: 'single', channels: [{ range: 1, key: 'pump' }, { range: 2, key: 'heater' }, { range: 4, direction: 1, key: 'dryer' }] },
      { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }
    ],
    virtualLoads: []
  });
  assert.equal(toHex(encodeCtGroup(1, meter.groups[0])), '6700000100000200010400');
  const r = engine.ingest(engine.createState(60000), meter, uplink, {}, T0);
  assert.deepEqual(r.releases.map((e) => e.load.key), ['pump', 'heater', 'dryer']);
  assert.deepEqual(Object.keys(r.releases[0].reading.legs), ['L1']);
  assert.deepEqual(Object.keys(r.releases[1].reading.legs), ['L2']);
  assert.deepEqual(Object.keys(r.releases[2].reading.legs), ['L3']);
});

test('unused channels are skipped and Rogowski groups stay uniform', () => {
  const meter = exampleMeter();
  assert.equal(meter.groups[0].channels[2].range, 0, 'A3 unused');
  const mixed = normalizeMeter({ groups: [{ sensor: 'rogowski', channels: [{ range: 2 }, { range: 0 }, { range: 5 }] }] });
  assert.deepEqual(mixed.groups[0].channels.map((c) => c.range), [5, 0, 5]);
  const ctWith5 = normalizeMeter({ groups: [{ sensor: 'ct', channels: [{ range: 5 }] }] });
  assert.equal(ctWith5.groups[0].channels[0].range, 0, '4000 A is only valid for coils');
});

test('0.1.x configs (range per group, leg per channel) are migrated', () => {
  const old = normalizeMeter({
    groups: [{ sensor: 'ct', range: 2, type: 0, channels: [{ leg: 'L1', direction: 0 }, { leg: 'L2', direction: 1 }, { leg: 'unused', direction: 0 }] }],
    loads: [{ key: 'panel', channels: ['A1', 'A2'] }]
  });
  assert.deepEqual(old.groups[0].channels.map((c) => [c.range, c.direction]), [[2, 0], [2, 1], [0, 0]]);
  assert.equal(old.groups[0].layout, 'single');
  assert.deepEqual(old.loads.map((l) => [l.key, l.channels.join(',')]), [['panel', 'A1,A2']]);
});

test('split-phase layout: channel 3 can be its own load', () => {
  const meter = exampleMeter({
    groups: [
      { sensor: 'ct', layout: 'split', channels: [{ range: 2, key: 'panel' }, { range: 2, key: 'ignored' }, { range: 1, key: 'pump' }] },
      { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }
    ],
    virtualLoads: []
  });
  assert.deepEqual(meter.loads.map((l) => [l.key, l.channels.join(',')]), [['panel', 'A1,A2'], ['pump', 'A3']]);
  assert.equal(meter.groups[0].type, 0, 'split-phase runs in single-phase mode');
});

test('three-phase layout uses the group values the meter reports', () => {
  const meter = exampleMeter({
    groups: [
      { sensor: 'ct', layout: 'three', channels: [{ range: 4, key: 'chiller' }, { range: 4 }, { range: 4 }] },
      { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }
    ],
    virtualLoads: []
  });
  assert.equal(meter.groups[0].type, 1);
  assert.equal(toHex(encodeCtGroup(1, meter.groups[0])), '6701000400000400000400');
  // mask bit 0 = three-phase: one value per group
  const frame = {
    time: uplink.time,
    deviceInfo: uplink.deviceInfo,
    object: {
      active_power1: { mask1: 0, mask2: 1, group1_value: 12.5, group2: { chan1: 0, chan2: 0, chan3: 0 } },
      forward_active_energy1: { mask1: 0, mask2: 1, group1_value: 100.25, group2: { chan1: 0, chan2: 0, chan3: 0 } },
      power_factor: { mask1: 0, group1_value: 0.9 }
    }
  };
  const r = engine.ingest(engine.createState(60000), meter, frame, {}, T0);
  assert.equal(r.releases.length, 1);
  const o = buildMessage(meter, r.releases[0], frame).payload.object;
  assert.equal(o.act_power_total, 12.5);
  assert.equal(o.act_energy_total, 100.25);
  assert.equal(o.pf_total, 0.9);
  assert.equal(o.act_power_a, undefined);
});

test('virtual loads combine three-phase totals with split-phase legs', () => {
  const meter = exampleMeter({
    groups: [
      { sensor: 'ct', layout: 'three', channels: [{ range: 4, key: 'main3' }, { range: 4 }, { range: 4 }] },
      { sensor: 'ct', layout: 'split', channels: [{ range: 2, key: 'sub' }, { range: 2 }, { range: 0 }] },
      { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }
    ],
    virtualLoads: [{ key: 'rest', members: '+ main3 - sub' }]
  });
  const frame = {
    time: uplink.time,
    deviceInfo: uplink.deviceInfo,
    object: {
      active_power1: { mask1: 0, mask2: 1, group1_value: 10, group2: { chan1: 1, chan2: 2, chan3: 0 } },
      forward_active_energy1: { mask1: 0, mask2: 1, group1_value: 50, group2: { chan1: 5, chan2: 6, chan3: 0 } }
    }
  };
  const r = engine.ingest(engine.createState(60000), meter, frame, {}, T0);
  const rest = r.releases.find((e) => e.load.key === 'rest');
  const o = buildMessage(meter, rest, frame).payload.object;
  assert.equal(o.act_power_total, 7);
  assert.equal(o.act_energy_total, 39);
});

test('service: wiring command and readback', () => {
  const { encodeWiring } = require('../lib/encode');
  const { compareWiring } = require('../lib/messages');
  assert.equal(toHex(encodeWiring('split-240')), '6600');
  assert.equal(toHex(encodeWiring('delta')), '6601');
  assert.equal(toHex(encodeRead(['wiring'])), 'ef0166');
  const meter = exampleMeter({ service: 'delta' });
  assert.deepEqual(compareWiring(meter, { voltage_interface: 0 }), { match: false, configured: 'three-wire', reported: 'four-wire' });
  assert.equal(compareWiring(meter, {}), null);
});

test('service: old split-phase value maps to 120/240, delta forces three-phase', () => {
  assert.equal(normalizeMeter({ service: 'split-phase' }).service, 'split-240');
  assert.equal(normalizeMeter({}).service, 'split-240');
  const delta = normalizeMeter({ service: 'delta', groups: [{ layout: 'split', channels: [{ range: 2, key: 'x' }, { range: 2 }, { range: 2 }] }] });
  assert.equal(delta.groups[0].layout, 'three');
  assert.equal(delta.groups[0].type, 1);
  assert.equal(delta.loads[0].totalGroup, 1);
});

test('line-to-line voltage follows the service', () => {
  const withVolts = clone(uplink);
  withVolts.object.voltage = [{ value: 121 }, { value: 119 }, { value: 0 }];
  const ll = (service) => {
    const meter = exampleMeter({ service });
    const r = engine.ingest(engine.createState(60000), meter, withVolts, {}, T0);
    return buildMessage(meter, r.releases[0], withVolts).payload.object;
  };
  const split = ll('split-240');
  assert.equal(split.volts_ln_a, 121);
  assert.equal(split.volts_ll_ab, 240);
  const wye = ll('wye-208');
  assert.ok(Math.abs(wye.volts_ll_ab - Math.sqrt(121 * 121 + 119 * 119 + 121 * 119)) < 1e-5, 'wye L-L');
  assert.equal(ll('single').volts_ll_ab, undefined);
});

test('split-phase with meter totals: three-phase mode, channel 3 unused', () => {
  const meter = exampleMeter({
    groups: [
      { sensor: 'ct', layout: 'split', report: 'group', channels: [{ range: 2, key: 'panel' }, { range: 2 }, { range: 1, key: 'pump' }] },
      { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }, { sensor: 'ct', channels: [] }
    ],
    virtualLoads: []
  });
  assert.equal(meter.groups[0].type, 1);
  assert.equal(meter.groups[0].channels[2].range, 0);
  assert.deepEqual(meter.loads.map((l) => [l.key, l.totalGroup]), [['panel', 1]]);
  assert.equal(toHex(encodeCtGroup(1, meter.groups[0])), '6701000200000200000000');
  const frame = {
    time: uplink.time,
    deviceInfo: uplink.deviceInfo,
    object: {
      active_power1: { mask1: 0, mask2: 1, group1_value: 3.1, group2: { chan1: 0, chan2: 0, chan3: 0 } },
      forward_active_energy1: { mask1: 0, mask2: 1, group1_value: 42, group2: { chan1: 0, chan2: 0, chan3: 0 } }
    }
  };
  const r = engine.ingest(engine.createState(60000), meter, frame, {}, T0);
  const o = buildMessage(meter, r.releases[0], frame).payload.object;
  assert.equal(o.act_power_total, 3.1);
  assert.equal(o.act_energy_total, 42);
});
