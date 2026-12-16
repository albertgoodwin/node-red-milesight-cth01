'use strict';

const { encodeCtGroup, encodeWiring, encodeRead, expectedRanges, groupNumber, toDownlink, toHex } = require('../lib/encode');
const discovery = require('../lib/discovery');
const { GROUP_LETTERS, normalizeCt } = require('../lib/model');

module.exports = function (RED) {
  function Cth01WriteSettingsNode(config) {
    RED.nodes.createNode(this, config);
    discovery.useStore(this.context().global);
    const node = this;
    const meterNode = RED.nodes.getNode(config.meter);
    const fPort = Number(config.fPort) || 85;
    const confirmed = config.confirmed === true;
    const followSeconds = config.follow === false ? 0 : Math.max(0, Number(config.followDelay) || 10);
    // CT settings live on this node since 0.3.0. Older flows kept them in the meter config.
    const ownCt = Array.isArray(config.ct) && config.ct.length ? normalizeCt(config.ct) : null;
    const configured = ownCt
      ? GROUP_LETTERS.filter((l, i) => ownCt[i].write)
      : GROUP_LETTERS.filter((l) => config['group' + l] !== false);
    const writeWiring = config.wiring === true;
    const timers = new Set();

    if (!meterNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'no meter configured' });
      return;
    }

    node.on('input', (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      const meter = meterNode.meter;
      const ct = ownCt || meter.legacyCt;
      const seen = discovery.get(meter.devEui);
      const link = { fPort, confirmed, applicationId: seen && seen.applicationId };
      try {
        const letters = Array.isArray(msg.groups) ? msg.groups.map(String) : configured;
        const wiring = typeof msg.wiring === 'boolean' ? msg.wiring : writeWiring;
        if (!letters.length && !wiring) throw new Error('nothing selected to write');
        if (letters.length && !ct) throw new Error('no CT settings: open this node and set them, or copy them from the meter');
        const out = [];
        const warnings = [];
        if (wiring) {
          const bytes = encodeWiring(meter.service);
          const dl = toDownlink(meter, bytes, link);
          dl.cth01 = { action: 'write-wiring', group: 'wiring', hex: toHex(bytes) };
          out.push(dl);
        }
        for (const letter of letters) {
          const n = groupNumber(letter);
          if (!(n >= 1 && n <= 4)) throw new Error('unknown group: ' + letter);
          const group = ct[n - 1];
          if (expectedRanges(group).includes(5)) warnings.push(GROUP_LETTERS[n - 1]);
          const bytes = encodeCtGroup(n, group);
          const dl = toDownlink(meter, bytes, link);
          dl.cth01 = { action: 'write-ct', group: GROUP_LETTERS[n - 1], hex: toHex(bytes) };
          out.push(dl);
        }
        if (warnings.length) {
          node.warn(`Group ${warnings.join(', ')} uses range 5 (4000 A Rogowski). Some firmware (seen on v1.1) ignores this over LoRaWAN; set it with Milesight ToolBox if the readback still shows the old range.`);
        }
        out.forEach((m) => send(m));
        node.status({ fill: 'green', shape: 'dot', text: `sent ${out.map((m) => m.cth01.group).join(', ')} · ${new Date().toLocaleTimeString()}` });

        if (followSeconds > 0) {
          const t = setTimeout(() => {
            timers.delete(t);
            const items = wiring ? ['wiring', 'ct'] : ['ct'];
            const bytes = encodeRead(items);
            const dl = toDownlink(meter, bytes, link);
            dl.cth01 = { action: 'read', items, hex: toHex(bytes) };
            send(dl);
          }, followSeconds * 1000);
          timers.add(t);
        }
        done();
      } catch (err) {
        node.status({ fill: 'red', shape: 'ring', text: err.message });
        done(err);
      }
    });

    node.on('close', () => {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    });
  }

  RED.nodes.registerType('cth01-write-settings', Cth01WriteSettingsNode);
};
