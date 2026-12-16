'use strict';

const engine = require('../lib/engine');
const { buildMessage } = require('../lib/messages');
const { layoutIssues, describeReadback } = require('../lib/settings');
const discovery = require('../lib/discovery');
const { parseSettingsReply, answeredQueries } = require('../lib/commands');

const QUANTITIES = ['kw', 'kwh_fwd', 'a', 'v', 'pf'];

module.exports = function (RED) {
  function Cth01ProcessorNode(config) {
    RED.nodes.createNode(this, config);
    discovery.useStore(this.context().global);
    const node = this;
    const windowMs = Math.max(1, Number(config.window) || 60) * 1000;
    const required = QUANTITIES.filter((q) => config['req_' + q] === true || (config['req_' + q] === undefined && (q === 'kw' || q === 'kwh_fwd')));
    const options = { required, history: config.history === 'drop' ? 'drop' : 'separate' };

    // 'all' (default) routes by DevEUI to every meter config node. An old flow with only `meter` set means one selected meter.
    let selectedIds = null;
    if (config.meters === 'selected') selectedIds = Array.isArray(config.meterIds) ? config.meterIds : [];
    else if (config.meters === undefined && config.meter) selectedIds = [config.meter];

    // devEui -> { meter, state, modes, modeKey, timer, total, released }
    const entries = new Map();
    let unmatched = 0;
    let lastRelease = '';

    // Meter configs by DevEUI. Config nodes can start after this node, so look up lazily per message and on status refresh.
    function findMeters() {
      const found = new Map();
      const add = (cfgNode) => {
        const meter = cfgNode && cfgNode.meter;
        if (meter && meter.devEui) found.set(String(meter.devEui).toLowerCase(), meter);
      };
      if (selectedIds) {
        selectedIds.forEach((id) => add(RED.nodes.getNode(id)));
      } else {
        RED.nodes.eachNode((n) => {
          if (n.type === 'cth01-meter') add(RED.nodes.getNode(n.id));
        });
      }
      return found;
    }

    function entryFor(devEui) {
      const meter = findMeters().get(devEui);
      if (!meter) return null;
      let e = entries.get(devEui);
      if (!e || e.meter !== meter) {
        if (e && e.timer) clearTimeout(e.timer);
        e = {
          meter,
          state: engine.createState(windowMs),
          // The mode each group was last seen in (from the shape of the uplinks): { A: 'single' | 'three' }
          modes: {},
          modeKey: '',
          timer: null,
          total: meter.loads.length + meter.virtualLoads.length,
          released: null
        };
        entries.set(devEui, e);
      }
      return e;
    }

    function errorIssues(e) {
      return layoutIssues(e.meter, e.modes).filter((i) => i.level === 'error');
    }

    function showStatus(flash) {
      const meters = findMeters();
      if (!meters.size) {
        node.status({ fill: 'red', shape: 'ring', text: 'no meters configured' });
        return;
      }
      const n = `${meters.size} meter${meters.size > 1 ? 's' : ''}`;
      for (const e of entries.values()) {
        const issues = errorIssues(e);
        if (issues.length) {
          const i = issues[0];
          node.status({ fill: 'red', shape: 'dot', text: `${e.meter.name}: group ${i.group} three-phase, ${i.loads.join(', ')} blocked` });
          return;
        }
      }
      if (flash) {
        node.status(flash);
        return;
      }
      const seen = [...entries.values()].filter((e) => e.released !== null);
      if (!seen.length) {
        node.status({ fill: 'grey', shape: 'ring', text: `waiting · ${n}` });
        return;
      }
      const rel = seen.reduce((s, e) => s + e.released, 0);
      const tot = seen.reduce((s, e) => s + e.total, 0);
      const open = [...entries.values()].filter((e) => e.state.buffer.started !== null).length;
      node.status({ fill: rel === tot && !open ? 'green' : 'yellow', shape: 'dot', text: `${n} · released ${rel}/${tot}${lastRelease ? ' · ' + lastRelease : ''}${unmatched ? ' · ' + unmatched + ' unmatched' : ''}` });
    }

    function onExpire(e, send) {
      e.timer = null;
      const result = engine.expire(e.state, e.meter);
      if (result.incomplete.length) {
        send([null, null, {
          topic: 'cth01/incomplete',
          payload: {
            meter: e.meter.name,
            devEui: e.meter.devEui,
            missing: result.incomplete,
            frames: result.frames,
            windowSeconds: windowMs / 1000,
            modes: Object.assign({}, e.modes),
            issues: errorIssues(e)
          }
        }]);
        showStatus({ fill: 'yellow', shape: 'ring', text: `${e.meter.name}: incomplete, ${result.incomplete.length} loads` });
      }
    }

    showStatus();

    node.on('input', (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      const uplink = msg.payload;
      const info = uplink && uplink.deviceInfo;
      if (!info || !info.devEui || !uplink.object) {
        done();
        return;
      }
      discovery.record(uplink);
      const e = entryFor(String(info.devEui).toLowerCase());
      if (!e) {
        unmatched++;
        showStatus();
        done();
        return;
      }
      const meter = e.meter;
      const { state, modes } = e;

      try {
        const result = engine.ingest(state, meter, uplink, options, Date.now());
        const out1 = [...result.history.releases, ...result.releases].map((entry) => buildMessage(meter, entry, uplink));
        let out2 = null;

        // A group changed mode (or was seen for the first time): report it on output 2.
        Object.assign(modes, result.modes);
        const key = JSON.stringify(modes);
        if (Object.keys(result.modes).length && key !== e.modeKey) {
          e.modeKey = key;
          out2 = { topic: 'cth01/modes', payload: { meter: meter.name, devEui: meter.devEui, modes: Object.assign({}, modes), issues: layoutIssues(meter, modes) } };
        }

        let flash = null;
        if (Object.keys(result.readback).length) {
          const parsed = parseSettingsReply(uplink.object);
          const failed = parsed.acks.filter((a) => !a.ok);
          const acksOnly = Object.keys(result.readback).every((k) => k === 'ans');
          if (Object.keys(parsed.settings).length) discovery.recordSnapshot(meter.devEui, parsed.settings);
          discovery.recordAnswers(meter.devEui, answeredQueries(uplink.object));
          if (acksOnly) {
            out2 = { topic: 'cth01/ack', payload: { meter: meter.name, devEui: meter.devEui, acks: parsed.acks } };
            flash = failed.length
              ? { fill: 'red', shape: 'dot', text: `${meter.name}: ack failed: ${failed[0].command || '?'} ${failed[0].text}` }
              : { fill: 'green', shape: 'dot', text: `${meter.name}: ${parsed.acks.length} ack${parsed.acks.length === 1 ? '' : 's'} OK` };
          } else {
            const described = describeReadback(meter, result.readback);
            discovery.recordSettings(meter.devEui, described);
            for (const [letter, g] of Object.entries(described.groups)) modes[letter] = g.mode;
            e.modeKey = JSON.stringify(modes);
            out2 = {
              topic: 'cth01/settings',
              payload: {
                meter: meter.name,
                devEui: meter.devEui,
                readback: result.readback,
                groups: described.groups,
                wiring: described.wiring,
                issues: described.issues,
                settings: parsed.settings,
                acks: parsed.acks
              }
            };
            const problems = described.issues.filter((i) => i.level !== 'info');
            if (failed.length) {
              flash = { fill: 'red', shape: 'dot', text: `${meter.name}: ack failed: ${failed[0].command || '?'} ${failed[0].text}` };
            } else {
              flash = problems.length
                ? { fill: 'red', shape: 'dot', text: `${meter.name}: settings, ${problems.length} issue${problems.length > 1 ? 's' : ''} (see output 2)` }
                : { fill: 'green', shape: 'dot', text: `${meter.name}: settings readback OK` };
            }
          }
        }

        let out3 = null;
        if (result.history.incomplete.length) {
          out3 = { topic: 'cth01/incomplete', payload: { meter: meter.name, devEui: meter.devEui, history: result.history.incomplete } };
        }

        send([out1.length ? out1 : null, out2, out3]);

        if (result.cycleComplete) {
          if (e.timer) clearTimeout(e.timer);
          e.timer = null;
          e.released = e.total;
          lastRelease = new Date().toLocaleTimeString();
        } else if (state.buffer.started !== null) {
          e.released = state.buffer.released.size;
          if (!e.timer) e.timer = setTimeout(() => onExpire(e, send), windowMs);
        }
        showStatus(flash);
        done();
      } catch (err) {
        done(err);
      }
    });

    node.on('close', () => {
      for (const e of entries.values()) {
        if (e.timer) clearTimeout(e.timer);
        e.timer = null;
      }
      entries.clear();
    });
  }

  RED.nodes.registerType('cth01-processor', Cth01ProcessorNode);
};
