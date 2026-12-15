'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const helper = require('node-red-node-test-helper');

const meterNode = require('../nodes/cth01-meter.js');
const loadsNode = require('../nodes/cth01-loads.js');
const writeNode = require('../nodes/cth01-write-settings.js');
const readNode = require('../nodes/cth01-read-settings.js');
const uplink = require('./fixtures/uplink-split-phase.json');

helper.init(require.resolve('node-red'));

const split = (sensor, range, key) => ({ sensor, layout: 'split', channels: [{ range, direction: 0, key }, { range, direction: 0 }, { range: 0, direction: 0 }] });
const meterConfig = {
  id: 'm1',
  type: 'cth01-meter',
  name: 'Example CTH01',
  devEui: '24E1240000000001',
  groups: [
    split('rogowski', 5, 'site_main'),
    split('ct', 2, 'site_sub1'),
    split('ct', 2, 'site_sub2'),
    split('ct', 1, '')
  ],
  virtualLoads: [{ key: 'site_zone3', label: 'Zone 3', members: [{ load: 'site_main', sign: 1 }, { load: 'site_sub1', sign: -1 }, { load: 'site_sub2', sign: -1 }] }],
  applicationName: 'energy_meters'
};

test.beforeEach(() => new Promise((resolve) => helper.startServer(resolve)));
test.afterEach(() => helper.unload().then(() => new Promise((resolve) => helper.stopServer(resolve))));

function load(nodes, flow) {
  return new Promise((resolve) => helper.load(nodes, flow, resolve));
}

test('cth01-loads releases each load as its own message', async () => {
  await load([meterNode, loadsNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-loads', meter: 'm1', window: 60, wires: [['out'], [], []] },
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

test('cth01-loads ignores other devices', async () => {
  await load([meterNode, loadsNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-loads', meter: 'm1', window: 60, wires: [['out'], [], []] },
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
  await load([meterNode, loadsNode, readNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-loads', meter: 'm1', window: 60, wires: [[], [], []] },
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
  await load([meterNode, loadsNode, writeNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-loads', meter: 'm1', window: 60, wires: [[], [], []] },
    { id: 'w1', type: 'cth01-write-settings', meter: 'm1', groupA: false, groupB: true, groupC: true, groupD: false, fPort: 85, follow: false, wires: [['out']] },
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
