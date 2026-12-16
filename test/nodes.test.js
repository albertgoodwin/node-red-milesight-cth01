'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const helper = require('node-red-node-test-helper');

const meterNode = require('../nodes/cth01-meter.js');
const processorNode = require('../nodes/cth01-processor.js');
const writeNode = require('../nodes/cth01-write-settings.js');
const readNode = require('../nodes/cth01-read-settings.js');
const uplink = require('./fixtures/uplink-split-phase.json');

helper.init(require.resolve('node-red'));

const split = (key) => ({ layout: 'split', channels: [{ key }, {}, {}] });
const ctGroup = (write, range) => ({ write, sensor: 'ct', mode: 'single', channels: [{ range, direction: 0 }, { range, direction: 0 }, { range: 0, direction: 0 }] });
const meterConfig = {
  id: 'm1',
  type: 'cth01-meter',
  name: 'Example CTH01',
  devEui: '24E1240000000001',
  groups: [
    split('site_main'),
    split('site_sub1'),
    split('site_sub2'),
    split('')
  ],
  virtualLoads: [{ key: 'site_zone3', label: 'Zone 3', members: [{ load: 'site_main', sign: 1 }, { load: 'site_sub1', sign: -1 }, { load: 'site_sub2', sign: -1 }] }],
  applicationName: 'energy_meters'
};

test.beforeEach(() => new Promise((resolve) => helper.startServer(resolve)));
test.afterEach(() => helper.unload().then(() => new Promise((resolve) => helper.stopServer(resolve))));

function load(nodes, flow) {
  return new Promise((resolve) => helper.load(nodes, flow, resolve));
}

test('cth01-processor releases each load as its own message', async () => {
  await load([meterNode, processorNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-processor', meter: 'm1', window: 60, wires: [['out'], [], []] },
    { id: 'out', type: 'helper' }
  ]);
  const out = helper.getNode('out');
  const received = [];
  const done = new Promise((resolve) => out.on('input', (msg) => { received.push(msg); if (received.length === 4) resolve(); }));
  helper.getNode('n1').receive({ payload: uplink });
  await done;

  assert.deepEqual(received.map((m) => m.device_name), ['site_main', 'site_sub1', 'site_sub2', 'site_zone3']);
  const zone = received[3];
  assert.equal(zone.application_name, 'energy_meters');
  assert.ok(Math.abs(zone.payload.object.act_power_total - 1.902) < 1e-9);
});

test('cth01-processor ignores other devices', async () => {
  await load([meterNode, processorNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-processor', meter: 'm1', window: 60, wires: [['out'], [], []] },
    { id: 'out', type: 'helper' }
  ]);
  let count = 0;
  helper.getNode('out').on('input', () => count++);
  const other = JSON.parse(JSON.stringify(uplink));
  other.deviceInfo.devEui = '24e1240000000099';
  helper.getNode('n1').receive({ payload: other });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(count, 0);
});

test('downlink nodes take the application ID from the latest uplink', async () => {
  await load([meterNode, processorNode, readNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-processor', meter: 'm1', window: 60, wires: [[], [], []] },
    { id: 'r1', type: 'cth01-read-settings', meter: 'm1', read_ct: true, fPort: 85, wires: [['out']] },
    { id: 'out', type: 'helper' }
  ]);
  helper.getNode('n1').receive({ payload: uplink });
  const msg = await new Promise((resolve) => {
    helper.getNode('out').on('input', resolve);
    helper.getNode('r1').receive({});
  });
  assert.equal(msg.topic, 'application/00000000-0000-4000-8000-000000000001/device/24e1240000000001/command/down');
});

test('cth01-write-settings sends one downlink per group', async () => {
  await load([meterNode, processorNode, writeNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-processor', meter: 'm1', window: 60, wires: [[], [], []] },
    { id: 'w1', type: 'cth01-write-settings', meter: 'm1', ct: [ctGroup(false, 5), ctGroup(true, 2), ctGroup(true, 2), ctGroup(false, 1)], fPort: 85, follow: false, wires: [['out']] },
    { id: 'out', type: 'helper' }
  ]);
  const received = [];
  const done = new Promise((resolve) => helper.getNode('out').on('input', (msg) => { received.push(msg); if (received.length === 2) resolve(); }));
  helper.getNode('n1').receive({ payload: uplink });
  helper.getNode('w1').receive({});
  await done;

  assert.equal(received[0].topic, 'application/00000000-0000-4000-8000-000000000001/device/24e1240000000001/command/down');
  assert.equal(received[0].cth01.hex, '6800000200000200000000');
  assert.equal(received[1].cth01.hex, '6900000200000200000000');
  assert.equal(received[0].payload.fPort, 85);
});

test('cth01-read-settings sends the selected read commands', async () => {
  await load([meterNode, readNode], [
    Object.assign({}, meterConfig, { applicationId: '00000000-0000-4000-8000-000000000001' }),
    { id: 'r1', type: 'cth01-read-settings', meter: 'm1', read_ct: true, read_version: true, fPort: 85, wires: [['out']] },
    { id: 'out', type: 'helper' }
  ]);
  const msg = await new Promise((resolve) => {
    helper.getNode('out').on('input', resolve);
    helper.getNode('r1').receive({});
  });
  assert.equal(msg.cth01.hex, 'ef0167ef0168ef0169ef016aef01da');
  assert.equal(Buffer.from(msg.payload.data, 'base64').toString('hex'), 'ef0167ef0168ef0169ef016aef01da');
});

test('cth01-write-settings still works with CT settings kept in a 0.2.x meter config', async () => {
  const v02 = (sensor, range, key) => ({ sensor, layout: 'split', report: 'channels', type: 0, channels: [{ range, direction: 0, key }, { range, direction: 0 }, { range: 0, direction: 0 }] });
  await load([meterNode, writeNode], [
    Object.assign({}, meterConfig, { applicationId: '00000000-0000-4000-8000-000000000001', groups: [v02('rogowski', 5, 'a'), v02('ct', 2, 'b'), v02('ct', 2, 'c'), v02('ct', 1, 'd')] }),
    { id: 'w1', type: 'cth01-write-settings', meter: 'm1', groupA: true, groupB: false, groupC: false, groupD: false, fPort: 85, follow: false, wires: [['out']] },
    { id: 'out', type: 'helper' }
  ]);
  const msg = await new Promise((resolve) => {
    helper.getNode('out').on('input', resolve);
    helper.getNode('w1').receive({});
  });
  assert.equal(msg.cth01.hex, '6700000500000500000500');
});

test('cth01-processor reports group modes and settings replies on output 2', async () => {
  await load([meterNode, processorNode], [
    Object.assign({}, meterConfig, { groups: [{ layout: 'single', channels: [{ key: 'pump' }, { key: 'fan' }] }, split('sub'), split(''), split('')], virtualLoads: [] }),
    { id: 'n1', type: 'cth01-processor', meter: 'm1', window: 60, wires: [[], ['out'], []] },
    { id: 'out', type: 'helper' }
  ]);
  const received = [];
  const done = new Promise((resolve) => helper.getNode('out').on('input', (msg) => { received.push(msg); if (received.length === 2) resolve(); }));
  const object = {
    active_power1: { mask1: 0, mask2: 1, group1_value: 10, group2: { chan1: 1, chan2: 2, chan3: 0 } },
    forward_active_energy1: { mask1: 0, mask2: 1, group1_value: 50, group2: { chan1: 5, chan2: 6, chan3: 0 } }
  };
  helper.getNode('n1').receive({ payload: { time: uplink.time, deviceInfo: uplink.deviceInfo, object } });
  helper.getNode('n1').receive({ payload: { time: uplink.time, deviceInfo: uplink.deviceInfo, object: { current_interface1: { type: 1, config: [{ direction: 0, range: 2 }, { direction: 0, range: 2 }, { direction: 0, range: 0 }] } } } });
  await done;

  assert.equal(received[0].topic, 'cth01/modes');
  assert.deepEqual(received[0].payload.modes, { A: 'three', B: 'single' });
  assert.deepEqual(received[0].payload.issues[0].loads, ['pump', 'fan']);
  assert.equal(received[1].topic, 'cth01/settings');
  assert.equal(received[1].payload.groups.A.mode, 'three');
  assert.ok(received[1].payload.issues.some((i) => i.level === 'error' && i.group === 'A'));
});

const meter2Config = Object.assign({}, meterConfig, { id: 'm2', name: 'Second CTH01', devEui: '24E1240000000002' });
const uplink2 = (() => {
  const u = JSON.parse(JSON.stringify(uplink));
  u.deviceInfo.devEui = '24e1240000000002';
  return u;
})();

function collect(id, count) {
  const received = [];
  const done = new Promise((resolve) => helper.getNode(id).on('input', (msg) => { received.push(msg); if (received.length === count) resolve(); }));
  return { received, done };
}

test('cth01 processor releases several meters from one node in all mode', async () => {
  await load([meterNode, processorNode], [
    meterConfig,
    meter2Config,
    { id: 'n1', type: 'cth01-processor', meters: 'all', window: 60, wires: [['out'], [], []] },
    { id: 'out', type: 'helper' }
  ]);
  const { received, done } = collect('out', 8);
  helper.getNode('n1').receive({ payload: uplink });
  helper.getNode('n1').receive({ payload: uplink2 });
  await done;
  assert.equal(received.length, 8);
  assert.equal(received.filter((m) => m.payload.deviceInfo.devEui === '24e1240000000002').length, 4);
});

test('cth01 processor keeps a separate buffer per meter', async () => {
  await load([meterNode, processorNode], [
    meterConfig,
    meter2Config,
    { id: 'n1', type: 'cth01-processor', window: 60, wires: [['out'], [], []] },
    { id: 'out', type: 'helper' }
  ]);
  const partial = JSON.parse(JSON.stringify(uplink));
  partial.object = { active_power1: partial.object.active_power1 };
  const { received, done } = collect('out', 4);
  helper.getNode('n1').receive({ payload: partial });
  helper.getNode('n1').receive({ payload: uplink2 });
  await done;
  assert.ok(received.every((m) => m.payload.deviceInfo.devEui === '24e1240000000002'));
});

test('cth01 processor in selected mode ignores an unselected meter', async () => {
  await load([meterNode, processorNode], [
    meterConfig,
    meter2Config,
    { id: 'n1', type: 'cth01-processor', meters: 'selected', meterIds: ['m2'], window: 60, wires: [['out'], [], []] },
    { id: 'out', type: 'helper' }
  ]);
  const { received, done } = collect('out', 4);
  helper.getNode('n1').receive({ payload: uplink });
  helper.getNode('n1').receive({ payload: uplink2 });
  await done;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(received.length, 4);
  assert.ok(received.every((m) => m.payload.deviceInfo.devEui === '24e1240000000002'));
});

test('cth01 processor drops an uplink for an unknown DevEUI', async () => {
  await load([meterNode, processorNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-processor', window: 60, wires: [['out'], ['out'], ['out']] },
    { id: 'out', type: 'helper' }
  ]);
  let count = 0;
  helper.getNode('out').on('input', () => count++);
  helper.getNode('n1').receive({ payload: uplink2 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(count, 0);
});
