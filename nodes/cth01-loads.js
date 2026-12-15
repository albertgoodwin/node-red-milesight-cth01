'use strict';

const engine = require('../lib/engine');
const { buildMessage, compareCtReadback, compareWiring } = require('../lib/messages');
const discovery = require('../lib/discovery');

const QUANTITIES = ['kw', 'kwh_fwd', 'a', 'v', 'pf'];

module.exports = function (RED) {
  function Cth01LoadsNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const meterNode = RED.nodes.getNode(config.meter);
    const windowMs = Math.max(1, Number(config.window) || 60) * 1000;
    const required = QUANTITIES.filter((q) => config['req_' + q] === true || (config['req_' + q] === undefined && (q === 'kw' || q === 'kwh_fwd')));
    const options = { required, history: config.history === 'drop' ? 'drop' : 'separate' };
    const state = engine.createState(windowMs);
    let timer = null;

    if (!meterNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'no meter configured' });
      return;
    }
    const meter = meterNode.meter;
    const total = meter.loads.length + meter.virtualLoads.length;
    node.status({ fill: 'grey', shape: 'ring', text: `waiting · ${total} loads` });

    function showStatus() {
      const buf = state.buffer;
      if (buf.started === null) return;
      node.status({ fill: 'yellow', shape: 'dot', text: `${buf.released.size}/${total} loads · ${buf.frames} frames` });
    }

    function onExpire(send) {
      timer = null;
      const result = engine.expire(state, meter);
      if (result.incomplete.length) {
        send([null, null, {
          topic: 'cth01/incomplete',
          payload: { meter: meter.name, devEui: meter.devEui, missing: result.incomplete, frames: result.frames, windowSeconds: windowMs / 1000 }
        }]);
        node.status({ fill: 'yellow', shape: 'ring', text: `incomplete: ${result.incomplete.length} loads` });
      }
    }

    node.on('input', (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      const uplink = msg.payload;
      const info = uplink && uplink.deviceInfo;
      if (!info || !info.devEui || !uplink.object) {
        done();
        return;
      }
      discovery.record(uplink);
      if (String(info.devEui).toLowerCase() !== meter.devEui) {
        done();
        return;
      }

      try {
        const result = engine.ingest(state, meter, uplink, options, Date.now());
        const out1 = [...result.history.releases, ...result.releases].map((entry) => buildMessage(meter, entry, uplink));

        let out2 = null;
        if (Object.keys(result.readback).length) {
          out2 = {
            topic: 'cth01/readback',
            payload: {
              meter: meter.name,
              devEui: meter.devEui,
              readback: result.readback,
              ct: compareCtReadback(meter, result.readback),
              wiring: compareWiring(meter, result.readback)
            }
          };
          const mismatches = out2.payload.ct.filter((g) => !g.match).map((g) => g.group);
          if (out2.payload.wiring && !out2.payload.wiring.match) mismatches.push('wiring');
          node.status(mismatches.length
            ? { fill: 'red', shape: 'dot', text: `CT settings differ: ${mismatches.join(', ')}` }
            : { fill: 'green', shape: 'dot', text: 'settings readback received' });
        }

        let out3 = null;
        if (result.history.incomplete.length) {
          out3 = { topic: 'cth01/incomplete', payload: { meter: meter.name, devEui: meter.devEui, history: result.history.incomplete } };
        }

        send([out1.length ? out1 : null, out2, out3]);

        if (result.cycleComplete) {
          if (timer) clearTimeout(timer);
          timer = null;
          node.status({ fill: 'green', shape: 'dot', text: `released ${total}/${total} · ${new Date().toLocaleTimeString()}` });
        } else {
          if (!timer && state.buffer.started !== null) timer = setTimeout(() => onExpire(send), windowMs);
          if (!out2) showStatus();
        }
        done();
      } catch (err) {
        done(err);
      }
    });

    node.on('close', () => {
      if (timer) clearTimeout(timer);
      timer = null;
    });
  }

  RED.nodes.registerType('cth01-loads', Cth01LoadsNode);
};
