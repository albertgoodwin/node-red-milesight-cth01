'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const helper = require('node-red-node-test-helper');

const meterNode = require('../nodes/cth01-meter.js');
const processorNode = require('../nodes/cth01-processor.js');
const settingsNode = require('../nodes/cth01-settings.js');
const commandNode = require('../nodes/cth01-command.js');
const discovery = require('../lib/discovery');
const uplink = require('./fixtures/uplink-split-phase.json');

helper.init(require.resolve('node-red'));

const meterConfig = {
  id: 'm1',
  type: 'cth01-meter',
  name: 'Example CTH01',
  devEui: '24E1240000000001',
  applicationId: '00000000-0000-4000-8000-000000000001',
  groups: [{ layout: 'split', channels: [{ key: 'site_main' }, {}, {}] }, {}, {}, {}]
};

test.beforeEach(() => {
  discovery.clear();
  return new Promise((resolve) => helper.startServer(resolve));
});
test.afterEach(() => helper.unload().then(() => new Promise((resolve) => helper.stopServer(resolve))));

function load(nodes, flow) {
  return new Promise((resolve) => helper.load(nodes, flow, resolve));
}

const hexOf = (msg) => Buffer.from(msg.payload.data, 'base64').toString('hex');

// Sends msg into n1 and resolves with the `count` messages it emits (or the error it raises).
async function run(nodeConfig, msg, count) {
  await helper.unload();
  await load([meterNode, settingsNode, commandNode], [
    meterConfig,
    Object.assign({ id: 'n1', meter: 'm1', wires: [['out']] }, nodeConfig),
    { id: 'out', type: 'helper' }
  ]);
  const n1 = helper.getNode('n1');
  const received = [];
  const result = new Promise((resolve) => {
    helper.getNode('out').on('input', (m) => {
      received.push(m);
      if (received.length === count) resolve({ received });
    });
    n1.on('call:error', (call) => resolve({ error: String(call.args[0]) }));
    if (count === 0) setTimeout(() => resolve({ received }), 100);
  });
  n1.receive(msg);
  return result;
}

const settingsBase = { type: 'cth01-settings', follow: false, gap: 0 };
const bt = { include: true, bluetoothName: 'Milesight' };
const interval20 = { include: true, interval: 20 };

test('settings: packs commands under maxBytes and never splits one', async () => {
  const one = await run(Object.assign({ maxBytes: 50, settings: { reporting: interval20, device: bt } }, settingsBase), {}, 1);
  assert.equal(one.received.length, 1);
  assert.equal(hexOf(one.received[0]), '610114006cff7f64094d696c657369676874');
  assert.deepEqual(one.received[0].cth01.items, ['reporting.interval', 'reporting.items', 'device.bluetoothName']);
  assert.equal(one.received[0].topic, 'application/00000000-0000-4000-8000-000000000001/device/24e1240000000001/command/down');
  await helper.unload();

  const two = await run(Object.assign({ maxBytes: 8, settings: { reporting: interval20, device: bt } }, settingsBase), {}, 2);
  assert.deepEqual(two.received.map(hexOf), ['610114006cff7f', '64094d696c657369676874']);
  assert.equal(two.received[1].cth01.action, 'write');
  assert.equal(two.received[1].cth01.hex, '64094d696c657369676874');
});

test('settings: error when no section is included', async () => {
  const r = await run(Object.assign({ settings: { reporting: { include: false } } }, settingsBase), {}, 1);
  assert.match(r.error, /nothing to write/);
});

// There is no read-all downlink, so a read is the 0xEF queries it answers, packed under maxBytes.
test('settings: msg.action read sends the answered queries, packed', async () => {
  const r = await run(Object.assign({ settings: {} }, settingsBase), { action: 'read' }, 23);
  const hex = r.received.map(hexOf).join('');
  assert.ok(r.received.every((m) => hexOf(m).length / 2 <= 8));
  assert.ok(r.received.every((m) => m.cth01.action === 'read'));
  for (const q of ['ef0167', 'ef016a', 'ef0166', 'ef02c501', 'ef02c503', 'ef01c7', 'ef017c', 'ef01da', 'ef02770b', 'ef027802', 'ef027a00']) assert.ok(hex.includes(q), q);
  for (const q of ['ef0160', 'ef0161', 'ef0163', 'ef0164', 'ef01c6', 'ef02c500', 'ef0177']) assert.ok(!hex.includes(q), q);
});

test('settings: action read on the node', async () => {
  const r = await run(Object.assign({ action: 'read', maxBytes: 200, settings: { device: bt } }, settingsBase), {}, 1);
  assert.match(hexOf(r.received[0]), /^ef01/);
});

test('settings: msg.settings is merged over the configured settings', async () => {
  const r = await run(Object.assign({ settings: { reporting: interval20 } }, settingsBase), { settings: { reporting: { interval: 15 } } }, 1);
  assert.equal(hexOf(r.received[0]).slice(0, 8), '61010f00');
  // and can switch a section on
  const r2 = await run(Object.assign({ settings: {} }, settingsBase), { settings: { device: bt } }, 1);
  assert.equal(hexOf(r2.received[0]), '64094d696c657369676874');
});

test('settings: a read of everything follows a write after the delay', async () => {
  const r = await run({ type: 'cth01-settings', follow: true, followDelay: 0.05, gap: 0, maxBytes: 200, settings: { device: bt } }, {}, 2);
  assert.equal(hexOf(r.received[0]), '64094d696c657369676874');
  assert.match(hexOf(r.received[1]), /^ef01/);
  assert.equal(r.received[1].cth01.action, 'read');
});

test('command: reboot sends 0xbe', async () => {
  const r = await run({ type: 'cth01-command', command: 'reboot' }, {}, 1);
  assert.equal(hexOf(r.received[0]), 'be');
  assert.equal(r.received[0].cth01.command, 'reboot');
});

test('command: msg.command overrides the node', async () => {
  const r = await run({ type: 'cth01-command', command: 'reboot' }, { command: 'report' }, 1);
  assert.equal(hexOf(r.received[0]), 'b9');
});

test('command: clear-energy needs allowDestructive and msg.confirm', async () => {
  const cfg = { type: 'cth01-command', command: 'clear-energy', channel: '0' };
  const noTick = await run(Object.assign({ allowDestructive: false }, cfg), { confirm: true }, 1);
  assert.match(noTick.error, /allow destructive/);
  await helper.unload();
  const noConfirm = await run(Object.assign({ allowDestructive: true }, cfg), {}, 1);
  assert.match(noConfirm.error, /msg\.confirm === true/);
  await helper.unload();
  const ok = await run(Object.assign({ allowDestructive: true }, cfg), { confirm: true }, 1);
  assert.equal(hexOf(ok.received[0]), '5f00');
});

test('command: history-range converts datetimes to unix seconds', async () => {
  const r = await run({ type: 'cth01-command', command: 'history-range' }, {
    args: { type: 1, start: '2026-01-01T00:00:00Z', end: 1767225600 + 3600 }
  }, 1);
  // 5c, type 1, start 1767225600 = 0x6955b900, end +3600 = 0x6955c710, both little-endian
  assert.equal(hexOf(r.received[0]), '5c0100b9556910c75569');
});

test('processor: settings reply carries the parsed settings and acks on output 2', async () => {
  await load([meterNode, processorNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-processor', meter: 'm1', window: 60, wires: [[], ['out2'], []] },
    { id: 'out2', type: 'helper' }
  ]);
  const frame = (object) => ({ payload: { time: uplink.time, deviceInfo: uplink.deviceInfo, object } });
  const out = [];
  helper.getNode('out2').on('input', (m) => out.push(m));

  helper.getNode('n1').receive(frame({
    reporting_interval: { minutes_of_time: 15 },
    bluetooth_name: { content: 'Milesight' },
    ans: [{ id: 'reporting_interval', result: 5 }]
  }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(out.length, 1);
  assert.equal(out[0].topic, 'cth01/settings');
  assert.equal(out[0].payload.settings.reporting.interval, 15);
  assert.equal(out[0].payload.settings.device.bluetoothName, 'Milesight');
  assert.equal(out[0].payload.acks[0].ok, false);
  assert.equal(out[0].payload.acks[0].command, '61');
  assert.equal(out[0].payload.acks[0].text, 'error write params');

  // acks only
  helper.getNode('n1').receive(frame({ ans: [{ id: 'reporting_interval', result: 0 }, { id: 'bluetooth_name', result: 0 }] }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(out.length, 2);
  assert.equal(out[1].topic, 'cth01/ack');
  assert.equal(out[1].payload.devEui, '24e1240000000001');
  assert.deepEqual(out[1].payload.acks.map((a) => a.ok), [true, true]);

  const snap = discovery.getSnapshot('24E1240000000001');
  assert.equal(snap.settings.reporting.interval, 15);
  assert.equal(snap.settings.device.bluetoothName, 'Milesight');
});

test('discovery snapshot deep-merges partial replies', () => {
  discovery.recordSnapshot('AA', { alarms: { current: [null, { enable: true, max: 5 }] }, reporting: { interval: 10 } });
  discovery.recordSnapshot('aa', { alarms: { current: [{ enable: false }, { min: 1 }] } });
  const s = discovery.getSnapshot('aa').settings;
  assert.deepEqual(s.alarms.current, [{ enable: false }, { enable: true, max: 5, min: 1 }]);
  assert.equal(s.reporting.interval, 10);
});

test('settings: unanswered read queries are re-sent, answered ones are not', async () => {
  const discovery = require('../lib/discovery');
  const { readQueries } = require('../lib/commands');
  discovery.clear();
  const total = readQueries().length;
  await helper.unload();
  await load([meterNode, settingsNode, commandNode], [
    meterConfig,
    { id: 'n1', type: 'cth01-settings', meter: 'm1', follow: false, maxBytes: 500, retries: 1, retryDelay: 0.1, gap: 0, settings: {}, wires: [['out']] },
    { id: 'out', type: 'helper' }
  ]);
  const devEui = helper.getNode('m1').meter.devEui;
  const received = [];
  const done = new Promise((resolve) => helper.getNode('out').on('input', (m) => { received.push(m); if (received.length === 2) resolve(); }));
  helper.getNode('n1').receive({ action: 'read' });
  // the meter answers the CT groups and one current alarm channel before the retry
  discovery.recordAnswers(devEui, ['66', '67', '68', '69', '6a', '7705']);
  await done;
  assert.equal(received[0].cth01.items.length, total);
  assert.equal(received[1].cth01.attempt, 1);
  const again = received[1].cth01.items;
  assert.equal(again.length, total - 6);
  assert.ok(!again.includes('67') && !again.includes('7705') && again.includes('7704') && again.includes('da'));
  // no third send: retries is 1
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(received.length, 2);
});

test('settings: downlinks are spaced by gap seconds', async () => {
  const t0 = Date.now();
  const r = await run(Object.assign({}, settingsBase, { gap: 0.15, maxBytes: 8, settings: { reporting: interval20, device: bt } }), {}, 2);
  assert.equal(r.received.length, 2);
  assert.ok(Date.now() - t0 >= 140, 'second downlink waited for the gap');
});

const noItems = () => {
  const items = {};
  for (const k of Object.keys(require('../lib/commands').normalizeSettings({}).reporting.items)) items[k] = false;
  return items;
};

test('settings: changes only skips what the meter already holds', async () => {
  const items = Object.assign(noItems(), { pf: true, active_power: true });
  discovery.recordSnapshot('24e1240000000001', { reporting: { items } });
  discovery.recordAnswers('24e1240000000001', ['6c']);
  const cfg = Object.assign({}, settingsBase, { maxBytes: 50, settings: { reporting: { include: true, interval: 20, items } } });
  const r = await run(cfg, {}, 1);
  assert.equal(r.received.length, 1);
  assert.deepEqual(r.received[0].cth01.items, ['reporting.interval']);
});

test('settings: a written setting is not trusted again until the meter answers', async () => {
  const items = Object.assign(noItems(), { pf: true });
  discovery.recordSnapshot('24e1240000000001', { reporting: { items } });
  discovery.recordAnswers('24e1240000000001', ['6c']);
  const cfg = Object.assign({}, settingsBase, { maxBytes: 50, settings: { reporting: { include: true, sendInterval: false, items: Object.assign(noItems(), { voltage: true }) } } });
  const r = await run(cfg, {}, 1);
  assert.deepEqual(r.received[0].cth01.items, ['reporting.items']);
  assert.ok(!discovery.answeredSince('24e1240000000001', 0).has('6c'));
});

test('settings: msg.force writes everything; nothing changed sends nothing', async () => {
  const items = Object.assign(noItems(), { pf: true });
  const seed = () => {
    discovery.recordSnapshot('24e1240000000001', { reporting: { items } });
    discovery.recordAnswers('24e1240000000001', ['6c']);
  };
  seed();
  const cfg = Object.assign({}, settingsBase, { maxBytes: 50, settings: { reporting: { include: true, sendInterval: false, items } } });
  const none = await run(cfg, {}, 0);
  assert.equal(none.received.length, 0);
  seed();
  const forced = await run(cfg, { force: true }, 1);
  assert.deepEqual(forced.received[0].cth01.items, ['reporting.items']);
});

test('discovery keeps its state in a context store across restarts', () => {
  const data = {};
  const ctx = { get: (k) => data[k], set: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); } };
  discovery.useStore(ctx);
  discovery.record({ deviceInfo: { devEui: '24E1240000000009', deviceName: 'm9', applicationId: 'app-9' } });
  discovery.recordSnapshot('24e1240000000009', { time: { timezone: -300 } });
  discovery.recordAnswers('24e1240000000009', ['c7'], 1000);
  discovery.clear(); // what a restart loses
  assert.equal(discovery.getSnapshot('24e1240000000009'), null);
  discovery.useStore(ctx);
  assert.equal(discovery.get('24e1240000000009').applicationId, 'app-9');
  assert.equal(discovery.getSnapshot('24e1240000000009').settings.time.timezone, -300);
  assert.ok(discovery.answeredSince('24e1240000000009', 999).has('c7'));
  discovery.forgetAnswers('24e1240000000009', ['c7']);
  assert.ok(!discovery.answeredSince('24e1240000000009', 0).has('c7'));
});
