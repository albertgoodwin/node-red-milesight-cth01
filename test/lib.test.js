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
  const meter = exampleMeter({ applicationName: 'energy_meters', location: 'Farm' });
  const r = engine.ingest(engine.createState(60000), meter, uplink, {}, T0);
  const msg = buildMessage(meter, r.releases[0], uplink);

  assert.equal(msg.device_name, 'site_main');
  assert.equal(msg.application_name, 'energy_meters');
  assert.equal(msg.tenant_name, 'Example Tenant');
  assert.equal(msg.source, 'LoRa');
  assert.equal(msg.direction, 'ingress');
  assert.equal(msg.topic, 'example_tenant/energy_meters/site_main');
  assert.equal(msg.payload.deviceInfo.deviceName, 'site_main');
  assert.equal(msg.payload.deviceInfo.tags.device_location, 'Farm');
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
  assert.equal(toHex(encodeCtGroup(1, meter.groups[0])), '6700000500000500000000');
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
  assert.throws(() => toDownlink(normalizeMeter({}), [0xef]), /application ID/);
});

test('settings readback is compared with the config', () => {
  const meter = exampleMeter();
  const rb = {
    current_interface1: { type: 0, config: [{ direction: 0, range: 4 }, { direction: 0, range: 4 }, { direction: 0, range: 0 }] },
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
