'use strict';

const { encodeRead, toDownlink, toHex, READ_COMMANDS } = require('../lib/encode');
const discovery = require('../lib/discovery');

module.exports = function (RED) {
  function Cth01ReadSettingsNode(config) {
    RED.nodes.createNode(this, config);
    discovery.useStore(this.context().global);
    const node = this;
    const meterNode = RED.nodes.getNode(config.meter);
    const fPort = Number(config.fPort) || 85;
    const confirmed = config.confirmed === true;
    const configured = Object.keys(READ_COMMANDS).filter((k) => config['read_' + k] === true);

    if (!meterNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'no meter configured' });
      return;
    }

    node.on('input', (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      try {
        const items = Array.isArray(msg.items) && msg.items.length ? msg.items : configured;
        if (!items.length) throw new Error('nothing selected to read');
        const bytes = encodeRead(items);
        const seen = discovery.get(meterNode.meter.devEui);
        const dl = toDownlink(meterNode.meter, bytes, { fPort, confirmed, applicationId: seen && seen.applicationId });
        dl.cth01 = { action: 'read', items, hex: toHex(bytes) };
        send(dl);
        node.status({ fill: 'green', shape: 'dot', text: `sent ${items.join(', ')} · ${new Date().toLocaleTimeString()}` });
        done();
      } catch (err) {
        node.status({ fill: 'red', shape: 'ring', text: err.message });
        done(err);
      }
    });
  }

  RED.nodes.registerType('cth01-read-settings', Cth01ReadSettingsNode);
};
