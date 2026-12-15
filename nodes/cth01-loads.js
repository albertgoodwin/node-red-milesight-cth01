'use strict';

const engine = require('../lib/engine');
const { buildMessage } = require('../lib/messages');
const { layoutIssues, describeReadback } = require('../lib/settings');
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
    // The mode each group was last seen in (from the shape of the uplinks): { A: 'single' | 'three' }
    const modes = {};
    let modeKey = '';
    let timer = null;

    if (!meterNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'no meter configured' });
      return;
    }
    const meter = meterNode.meter;
    const total = meter.loads.length + meter.virtualLoads.length;
    node.status({ fill: 'grey', shape: 'ring', text: `waiting · ${total} loads` });

    function currentIssues() {
      return layoutIssues(meter, modes).filter((i) => i.level === 'error');
    }

    function showStatus() {
      const issues = currentIssues();
      if (issues.length) {
        node.status({ fill: 'red', shape: 'dot', text: `group ${issues.map((i) => i.group).join(', ')} in three-phase mode: ${issues.flatMap((i) => i.loads).join(', ')} blocked` });
        return;
      }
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
          payload: {
            meter: meter.name,
            devEui: meter.devEui,
            missing: result.incomplete,
            frames: result.frames,
            windowSeconds: windowMs / 1000,
            modes: Object.assign({}, modes),
            issues: currentIssues()
          }
        }]);
        if (!currentIssues().length) node.status({ fill: 'yellow', shape: 'ring', text: `incomplete: ${result.incomplete.length} loads` });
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

        // A group changed mode (or was seen for the first time): report it on output 2.
        Object.assign(modes, result.modes);
        const key = JSON.stringify(modes);
        if (Object.keys(result.modes).length && key !== modeKey) {
          modeKey = key;
          out2 = { topic: 'cth01/modes', payload: { meter: meter.name, devEui: meter.devEui, modes: Object.assign({}, modes), issues: layoutIssues(meter, modes) } };
        }

        if (Object.keys(result.readback).length) {
          const described = describeReadback(meter, result.readback);
          discovery.recordSettings(meter.devEui, described);
          for (const [letter, g] of Object.entries(described.groups)) modes[letter] = g.mode;
          modeKey = JSON.stringify(modes);
          out2 = {
            topic: 'cth01/settings',
            payload: { meter: meter.name, devEui: meter.devEui, readback: result.readback, groups: described.groups, wiring: described.wiring, issues: described.issues }
          };
          const problems = described.issues.filter((i) => i.level !== 'info');
          node.status(problems.length
            ? { fill: 'red', shape: 'dot', text: `settings: ${problems.length} issue${problems.length > 1 ? 's' : ''} (see output 2)` }
            : { fill: 'green', shape: 'dot', text: 'settings readback OK' });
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
          if (!out2 || out2.topic !== 'cth01/settings') showStatus();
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
