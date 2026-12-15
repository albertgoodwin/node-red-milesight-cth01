'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const uplink = require('./fixtures/uplink-split-phase.json');
const farm = require('./fixtures/uplink-power-energy-pf.json');
const { exampleMeter, splitPhase, empty, frame, clone } = require('./helpers');
const { flatten } = require('../lib/flatten');
const engine = require('../lib/engine');
const { buildMessage } = require('../lib/messages');
const { encodeCtGroup, encodeWiring, encodeRead, toDownlink, toHex } = require('../lib/encode');
const { normalizeMeter, normalizeCt, normalizeCtGroup } = require('../lib/model');
const { groupModes, layoutIssues, describeReadback, compareWiring } = require('../lib/settings');

const close = (actual, expected, msg) => assert.ok(Math.abs(actual - expected) < 1e-9, `${msg}: ${actual} != ${expected}`);
const T0 = 1_000_000;
const ingest = (meter, f) => engine.ingest(engine.createState(60000), meter, f, {}, T0);

// --- decoding and buffering ----------------------------------------------------------------------------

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
  const r = ingest(exampleMeter(), uplink);
  assert.deepEqual(r.releases.map((e) => e.load.key), ['site_main', 'site_sub1', 'site_sub2', 'site_load_d', 'site_zone3']);
  assert.equal(r.cycleComplete, true);

  const zone = r.releases.find((e) => e.load.key === 'site_zone3');
  close(zone.reading.legs.L1.kw, 2.655 - 0.545 - 0.332, 'zone L1 kW');
  close(zone.reading.legs.L2.kw, 1.094 - 0.732 - 0.238, 'zone L2 kW');
  assert.equal(zone.virtual, true);
});

test('released message is a single meter for the energy workflow', () => {
  const meter = exampleMeter({ applicationName: 'energy_meters', location: 'Building 1' });
  const r = ingest(meter, uplink);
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
  const r = engine.ingest(state, meter, frame({ history: [rec] }), {}, T0);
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

test('virtual loads can reference other virtual loads', () => {
  const meter = exampleMeter({
    virtualLoads: [
      { key: 'outer', members: '+ site_zone3 - site_load_d' },
      { key: 'site_zone3', members: '+ site_main - site_sub1 - site_sub2' }
    ]
  });
  const outer = ingest(meter, uplink).releases.find((e) => e.load.key === 'outer');
  close(outer.reading.legs.L1.kw, 2.655 - 0.545 - 0.332 - 0, 'outer L1');
});

// --- layouts: the meter config describes loads only ---------------------------------------------------

test('single-phase layout: each channel with a key is a load on its own leg', () => {
  const meter = exampleMeter({
    groups: [{ layout: 'single', channels: [{ key: 'pump' }, { key: 'heater' }, { key: 'dryer' }] }, empty(), empty(), empty()],
    virtualLoads: []
  });
  const r = ingest(meter, uplink);
  assert.deepEqual(r.releases.map((e) => e.load.key), ['pump', 'heater', 'dryer']);
  assert.deepEqual(Object.keys(r.releases[0].reading.legs), ['L1']);
  assert.deepEqual(Object.keys(r.releases[1].reading.legs), ['L2']);
  assert.deepEqual(Object.keys(r.releases[2].reading.legs), ['L3']);
});

test('channels without a key are not loads', () => {
  const meter = exampleMeter({ groups: [{ layout: 'single', channels: [{ key: 'pump' }, {}, { key: '' }] }, empty(), empty(), empty()], virtualLoads: [] });
  assert.deepEqual(meter.loads.map((l) => l.key), ['pump']);
});

test('split-phase layout: channel 3 can be its own load', () => {
  const meter = exampleMeter({
    groups: [{ layout: 'split', channels: [{ key: 'panel' }, { key: 'ignored' }, { key: 'pump' }] }, empty(), empty(), empty()],
    virtualLoads: []
  });
  assert.deepEqual(meter.loads.map((l) => [l.key, l.channels.join(','), l.group]), [['panel', 'A1,A2', 1], ['pump', 'A3', undefined]]);
});

test('delta service forces three-phase layouts; old split-phase value maps to 120/240', () => {
  assert.equal(normalizeMeter({ service: 'split-phase' }).service, 'split-240');
  assert.equal(normalizeMeter({}).service, 'split-240');
  const delta = normalizeMeter({ service: 'delta', groups: [{ layout: 'split', channels: [{ key: 'x' }] }] });
  assert.equal(delta.groups[0].layout, 'three');
  assert.deepEqual(delta.loads[0].channels, ['A1', 'A2', 'A3']);
  assert.equal(delta.loads[0].group, 1);
});

// --- the meter's mode, read from each uplink ------------------------------------------------------------

// A frame from a meter with group A in three-phase mode and group B in single-phase mode.
const mixedModes = () => frame({
  active_power1: { mask1: 0, mask2: 1, group1_value: 10, group2: { chan1: 1, chan2: 2, chan3: 0 } },
  forward_active_energy1: { mask1: 0, mask2: 1, group1_value: 50, group2: { chan1: 5, chan2: 6, chan3: 0 } },
  power_factor: { mask1: 0, mask2: 1, group1_value: 0.9, group2: { chan1: 1, chan2: 1, chan3: 0 } },
  current: [{ value: 40 }, { value: 41 }, { value: 2 }, { value: 8 }, { value: 9 }, { value: 0 }]
});

test('group modes are read from the shape of each uplink', () => {
  assert.deepEqual(groupModes(flatten(uplink.object).fields), { A: 'single', B: 'single', C: 'single', D: 'single' });
  assert.deepEqual(groupModes(flatten(mixedModes().object).fields), { A: 'three', B: 'single' });
  assert.deepEqual(ingest(exampleMeter(), mixedModes()).modes, { A: 'three', B: 'single' });
});

test('split-phase loads release in either mode; group values fill in for missing channels', () => {
  const meter = exampleMeter({
    groups: [splitPhase('main'), splitPhase('sub'), empty(), empty()],
    virtualLoads: [{ key: 'rest', members: '+ main - sub' }]
  });
  const r = ingest(meter, mixedModes());
  assert.deepEqual(r.releases.map((e) => e.load.key), ['main', 'sub', 'rest']);
  const main = buildMessage(meter, r.releases[0], mixedModes()).payload.object;
  assert.equal(main.act_power_total, 10);
  assert.equal(main.act_energy_total, 50);
  assert.equal(main.pf_total, 0.9);
  assert.equal(main.current_a, 40, 'current stays per channel in three-phase mode');
  assert.equal(main.act_power_a, undefined);
  const rest = buildMessage(meter, r.releases[2], mixedModes()).payload.object;
  assert.equal(rest.act_power_total, 7);
  assert.equal(rest.act_energy_total, 39);
});

test('three-phase layout uses the group values the meter reports', () => {
  const meter = exampleMeter({ groups: [{ layout: 'three', channels: [{ key: 'chiller' }] }, empty(), empty(), empty()], virtualLoads: [] });
  const r = ingest(meter, mixedModes());
  assert.equal(r.releases.length, 1);
  const o = buildMessage(meter, r.releases[0], mixedModes()).payload.object;
  assert.equal(o.act_power_total, 10);
  assert.equal(o.current_c, 2);
});

test('single-channel loads in a three-phase group are blocked and reported', () => {
  const meter = exampleMeter({
    groups: [{ layout: 'single', channels: [{ key: 'pump' }, { key: 'heater' }] }, splitPhase('sub'), empty(), empty()],
    virtualLoads: []
  });
  const r = ingest(meter, mixedModes());
  assert.deepEqual(r.releases.map((e) => e.load.key), ['sub']);
  const issues = layoutIssues(meter, r.modes);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].level, 'error');
  assert.equal(issues[0].group, 'A');
  assert.deepEqual(issues[0].loads, ['pump', 'heater']);
});

test('a 0.2.x config with "meter totals" still releases when the meter stayed in single-phase mode', () => {
  const v02 = (key, range) => ({ sensor: 'ct', layout: 'split', report: 'group', type: 1, channels: [{ range, direction: 0, key }, { range, direction: 0 }, { range: 0, direction: 0 }] });
  const meter = normalizeMeter({
    devEui: '24e1240000000001',
    groups: [v02('main', 5), v02('sub_1', 2), v02('sub_2', 2), v02('load_d', 1)],
    virtualLoads: [{ key: 'zone', members: [{ load: 'main', sign: 1 }, { load: 'sub_1', sign: -1 }, { load: 'load_d', sign: -1 }] }]
  });
  const r = ingest(meter, farm);
  assert.deepEqual(r.releases.map((e) => e.load.key), ['main', 'sub_1', 'sub_2', 'load_d', 'zone']);
  const o = buildMessage(meter, r.releases[0], farm).payload.object;
  close(o.act_power_total, 3.777 + 3.325, 'main kW');
  assert.equal(o.act_power_a, 3.777);
  assert.deepEqual(layoutIssues(meter, r.modes), []);
});

// --- CT settings: written by cth01-write-settings, read back from the meter ------------------------------

test('CT group downlink bytes match the CTH01 layout', () => {
  const ct = normalizeCt([
    { sensor: 'rogowski', channels: [{ range: 5 }, { range: 5 }, { range: 0 }] },
    { sensor: 'ct', channels: [{ range: 2 }, { range: 2 }] },
    { sensor: 'ct', mode: 'three', channels: [{ range: 4 }, { range: 4 }, { range: 4 }] },
    { sensor: 'ct', channels: [{ range: 1 }, { range: 2 }, { range: 4, direction: 1 }] }
  ]);
  // 4000 A applies to the whole group, so a Rogowski group is written with code 5 on every channel
  assert.equal(toHex(encodeCtGroup(1, ct[0])), '6700000500000500000500');
  assert.equal(toHex(encodeCtGroup(2, ct[1])), '6800000200000200000000');
  assert.equal(toHex(encodeCtGroup(3, ct[2])), '6901000400000400000400');
  assert.equal(toHex(encodeCtGroup(4, ct[3])), '6a00000100000200010400');
  assert.equal(toHex(encodeRead(['ct'])), 'ef0167ef0168ef0169ef016a');
  assert.equal(toHex(encodeRead(['version', 'report'])), 'ef01daef016c');
});

test('Rogowski groups stay uniform; 4000 A is only valid for coils', () => {
  assert.deepEqual(normalizeCtGroup({ sensor: 'rogowski', channels: [{ range: 2 }, { range: 0 }, { range: 5 }] }).channels.map((c) => c.range), [5, 0, 5]);
  assert.equal(normalizeCtGroup({ sensor: 'ct', channels: [{ range: 5 }] }).channels[0].range, 0);
});

test('CT settings from older meter configs are kept for write-settings', () => {
  const v01 = normalizeMeter({
    groups: [{ sensor: 'ct', range: 2, type: 0, channels: [{ leg: 'L1', direction: 0 }, { leg: 'L2', direction: 1 }, { leg: 'unused', direction: 0 }] }],
    loads: [{ key: 'panel', channels: ['A1', 'A2'] }]
  });
  assert.deepEqual(v01.legacyCt[0].channels.map((c) => [c.range, c.direction]), [[2, 0], [2, 1], [0, 0]]);
  assert.equal(v01.legacyCt[0].mode, 'single');
  assert.deepEqual(v01.loads.map((l) => [l.key, l.channels.join(',')]), [['panel', 'A1,A2']]);

  const v02 = normalizeMeter({ groups: [{ sensor: 'rogowski', layout: 'split', report: 'group', channels: [{ range: 5, key: 'main' }, { range: 5 }, { range: 0 }] }] });
  assert.equal(v02.legacyCt[0].mode, 'three');
  assert.equal(v02.legacyCt[0].sensor, 'rogowski');

  // Saved by the 0.3.0 editor when it converts an older config
  const saved = normalizeMeter({ groups: [splitPhase('main')], legacyCt: [{ sensor: 'ct', channels: [{ range: 3 }] }] });
  assert.equal(saved.legacyCt[0].channels[0].range, 3);
  assert.equal(normalizeMeter({ groups: [splitPhase('main')] }).legacyCt, null);
});

test('settings readback is described and checked against the loads', () => {
  const meter = exampleMeter({ groups: [splitPhase('main'), { layout: 'single', channels: [{ key: 'pump' }, { key: 'fan' }] }, empty(), empty()], virtualLoads: [] });
  const d = describeReadback(meter, {
    current_interface1: { type: 0, config: [{ direction: 0, range: 5 }, { direction: 0, range: 5 }, { direction: 0, range: 5 }] },
    current_interface2: { type: 1, config: [{ direction: 1, range: 2 }, { direction: 0, range: 0 }, { direction: 0, range: 0 }] },
    current_interface3: { type: 0, config: [{ direction: 0, range: 1 }, { direction: 0, range: 0 }, { direction: 0, range: 0 }] },
    voltage_interface: 0
  });
  assert.deepEqual(d.groups.A, { mode: 'single', sensor: 'rogowski', channels: [0, 1, 2].map(() => ({ range: 5, rangeLabel: '4000 A', direction: 'forward' })) });
  assert.equal(d.groups.B.mode, 'three');
  assert.equal(d.groups.B.channels[0].direction, 'reverse');
  assert.deepEqual(d.wiring, { match: true, configured: 'four-wire', reported: 'four-wire' });
  const msgs = d.issues.map((i) => `${i.level}:${i.message.slice(0, 40)}`);
  assert.ok(!msgs.some((m) => m.includes('A3 has a CT range')), 'coils show 4000 A on unused channels: no notice');
  assert.ok(msgs.some((m) => m.startsWith('info:C1 has a CT range')), msgs.join('\n'));
  assert.ok(msgs.some((m) => m.startsWith('error:Group B is in three-phase mode')), msgs.join('\n'));
  assert.ok(msgs.some((m) => m.startsWith('error:B2 is part of fan')), msgs.join('\n'));
});

test('readback frames are routed apart from readings', () => {
  const r = ingest(exampleMeter(), frame({ current_interface1: { type: 0, config: [] }, version: { hardware_version: 'v1.1' } }));
  assert.deepEqual(Object.keys(r.readback).sort(), ['current_interface1', 'version']);
  assert.equal(r.releases.length, 0);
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

// --- service ---------------------------------------------------------------------------------------------

test('service: wiring command and readback', () => {
  assert.equal(toHex(encodeWiring('split-240')), '6600');
  assert.equal(toHex(encodeWiring('delta')), '6601');
  assert.equal(toHex(encodeRead(['wiring'])), 'ef0166');
  const meter = exampleMeter({ service: 'delta' });
  assert.deepEqual(compareWiring(meter, 'four-wire'), { match: false, configured: 'three-wire', reported: 'four-wire' });
  assert.equal(compareWiring(meter, null), null);
});

test('line-to-line voltage follows the service', () => {
  const withVolts = clone(uplink);
  withVolts.object.voltage = [{ value: 121 }, { value: 119 }, { value: 0 }];
  const ll = (service) => {
    const meter = exampleMeter({ service });
    return buildMessage(meter, ingest(meter, withVolts).releases[0], withVolts).payload.object;
  };
  const split = ll('split-240');
  assert.equal(split.volts_ln_a, 121);
  assert.equal(split.volts_ll_ab, 240);
  const wye = ll('wye-208');
  assert.ok(Math.abs(wye.volts_ll_ab - Math.sqrt(121 * 121 + 119 * 119 + 121 * 119)) < 1e-5, 'wye L-L');
  assert.equal(ll('single').volts_ll_ab, undefined);
});
