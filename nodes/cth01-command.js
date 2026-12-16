'use strict';

const { encodeCommand, COMMANDS } = require('../lib/commands');
const { toDownlink, toHex } = require('../lib/encode');
const discovery = require('../lib/discovery');

// A datetime-local string ('2026-12-01T08:30'), a unix time in seconds, or a Date, as unix seconds.
function toUnix(v) {
  if (v === undefined || v === null || v === '') return v;
  if (typeof v === 'number') return v;
  if (v instanceof Date) return Math.floor(v.getTime() / 1000);
  if (/^\d+$/.test(String(v))) return Number(v);
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? v : Math.floor(t / 1000);
}

module.exports = function (RED) {
  function Cth01CommandNode(config) {
    RED.nodes.createNode(this, config);
    discovery.useStore(this.context().global);
    const node = this;
    const meterNode = RED.nodes.getNode(config.meter);
    const fPort = Number(config.fPort) || 85;
    const confirmed = config.confirmed === true;
    const allowDestructive = config.allowDestructive === true;

    if (!meterNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'no meter configured' });
      return;
    }

    node.on('input', (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      const meter = meterNode.meter;
      const seen = discovery.get(meter.devEui);
      try {
        const command = msg.command || config.command || 'report';
        if (!COMMANDS[command]) throw new Error('unknown command: ' + command);
        if (COMMANDS[command].destructive && !(allowDestructive && msg.confirm === true)) {
          throw new Error(`${command} is destructive: refused unless "allow destructive" is ticked on the node and msg.confirm === true`);
        }
        const args = Object.assign({
          channel: config.channel,
          type: config.type,
          start: config.start,
          end: config.end,
          time: config.time
        }, msg.args);
        // Unset editor fields arrive as ''; leave them out so the encoder's defaults apply
        for (const k of Object.keys(args)) if (args[k] === '' || args[k] === undefined || args[k] === null) delete args[k];
        if (args.start !== undefined) args.start = toUnix(args.start);
        if (args.end !== undefined) args.end = toUnix(args.end);
        if (args.time !== undefined) args.time = toUnix(args.time);
        if (args.type === undefined && /^(clear-history|stop-history|history-)/.test(command)) args.type = 0;

        const bytes = encodeCommand(command, args);
        const dl = toDownlink(meter, bytes, { fPort, confirmed, applicationId: seen && seen.applicationId });
        dl.cth01 = { action: 'command', command, items: [command], hex: toHex(bytes) };
        send(dl);
        node.status({ fill: 'green', shape: 'dot', text: `${command} · ${new Date().toLocaleTimeString()}` });
        done();
      } catch (err) {
        node.status({ fill: 'red', shape: 'ring', text: err.message.slice(0, 60) });
        done(err);
      }
    });
  }

  RED.nodes.registerType('cth01-command', Cth01CommandNode);
};
