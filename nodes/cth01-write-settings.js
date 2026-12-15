'use strict';

const { encodeCtGroup, encodeRead, groupNumber, toDownlink, toHex } = require('../lib/encode');
const { GROUP_LETTERS } = require('../lib/model');

module.exports = function (RED) {
  function Cth01WriteSettingsNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const meterNode = RED.nodes.getNode(config.meter);
    const fPort = Number(config.fPort) || 85;
    const confirmed = config.confirmed === true;
    const followSeconds = config.follow === false ? 0 : Math.max(0, Number(config.followDelay) || 10);
    const configured = GROUP_LETTERS.filter((l) => config['group' + l] === true);
    const timers = new Set();

    if (!meterNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'no meter configured' });
      return;
    }

    node.on('input', (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      const meter = meterNode.meter;
      try {
        const letters = Array.isArray(msg.groups) && msg.groups.length ? msg.groups.map(String) : configured;
        if (!letters.length) throw new Error('no CT groups selected');
        const out = [];
        const warnings = [];
        for (const letter of letters) {
          const n = groupNumber(letter);
          if (!(n >= 1 && n <= 4)) throw new Error('unknown group: ' + letter);
          const group = meter.groups[n - 1];
          if (group.range === 5) warnings.push(GROUP_LETTERS[n - 1]);
          const bytes = encodeCtGroup(n, group);
          const dl = toDownlink(meter, bytes, { fPort, confirmed });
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
            const bytes = encodeRead(['ct']);
            const dl = toDownlink(meter, bytes, { fPort, confirmed });
            dl.cth01 = { action: 'read', items: ['ct'], hex: toHex(bytes) };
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
