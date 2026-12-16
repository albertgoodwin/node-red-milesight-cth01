'use strict';

const { normalizeSettings, encodeSettings, readQueries, deepMerge, diffSettings, confirmQuery } = require('../lib/commands');
const { expectedRanges, toDownlink, toHex } = require('../lib/encode');
const discovery = require('../lib/discovery');

// Consecutive commands go into one downlink while they fit in maxBytes. A command is never split;
// one longer than maxBytes goes alone.
function pack(entries, maxBytes) {
  const packs = [];
  let cur = null;
  for (const e of entries) {
    if (cur && cur.bytes.length + e.bytes.length <= maxBytes) {
      cur.bytes.push(...e.bytes);
      cur.items.push(e.section + '.' + e.item);
    } else {
      cur = { bytes: e.bytes.slice(), items: [e.section + '.' + e.item] };
      packs.push(cur);
    }
  }
  return packs;
}

module.exports = function (RED) {
  function Cth01SettingsNode(config) {
    RED.nodes.createNode(this, config);
    discovery.useStore(this.context().global);
    const node = this;
    const meterNode = RED.nodes.getNode(config.meter);
    const fPort = Number(config.fPort) || 85;
    const confirmed = config.confirmed === true;
    const maxBytes = Math.max(1, Number(config.maxBytes) || 8);
    const followSeconds = config.follow === false ? 0 : Math.max(0, Number(config.followDelay) || 10);
    const defaultAction = config.action === 'read' ? 'read' : 'write';
    // Write only what differs from what the meter last reported, when that report is recent enough.
    const changesOnly = config.changesOnly !== false;
    const trustMs = Math.max(0, config.trustHours === undefined || config.trustHours === '' ? 24 : Number(config.trustHours) || 0) * 3600 * 1000;
    const retries = config.retries === undefined || config.retries === '' ? 3 : Math.max(0, Math.round(Number(config.retries) || 0));
    const retrySeconds = Math.max(1, Number(config.retryDelay) || 30);
    // Downlinks go out `gap` seconds apart: a Class C meter sending its reply misses a downlink that arrives
    // meanwhile, so back-to-back downlinks were mostly lost on a real meter.
    const gapSeconds = config.gap === undefined || config.gap === '' ? 10 : Math.max(0, Number(config.gap) || 0);
    const queue = [];
    let pumping = null;
    let lastSent = 0;
    const pump = () => {
      if (pumping || !queue.length) return;
      const wait = Math.max(0, lastSent + gapSeconds * 1000 - Date.now());
      pumping = setTimeout(() => {
        pumping = null;
        const { m, sendFn } = queue.shift();
        sendFn(m);
        lastSent = Date.now();
        pump();
      }, wait);
    };
    const enqueue = (msgs, sendFn) => {
      for (const m of msgs) queue.push({ m, sendFn });
      pump();
    };
    const queueSeconds = () => queue.length * gapSeconds;
    const timers = new Set();
    const later = (fn, seconds) => {
      const t = setTimeout(() => { timers.delete(t); fn(); }, seconds * 1000);
      timers.add(t);
      return t;
    };
    let readCheck = null;

    if (!meterNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'no meter configured' });
      return;
    }

    node.on('input', (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      const meter = meterNode.meter;
      const seen = discovery.get(meter.devEui);
      const link = { fPort, confirmed, applicationId: seen && seen.applicationId };
      const stamp = () => new Date().toLocaleTimeString();
      // One 0xEF query per setting, packed. The meter drops some downlinks, so after retryDelay the queries
      // nobody answered since the read began are sent again, up to `retries` times.
      const sendQueries = (queries, attempt) => {
        const out = pack(queries, maxBytes).map((p) => {
          const dl = toDownlink(meter, p.bytes, link);
          dl.cth01 = { action: 'read', attempt, items: p.items.map((i) => i.replace('query.', '')), hex: toHex(p.bytes) };
          return dl;
        });
        enqueue(out, send);
        return out.length;
      };
      const readAll = () => {
        if (readCheck) { clearTimeout(readCheck); timers.delete(readCheck); }
        const queries = readQueries();
        const since = Date.now();
        let attempt = 0;
        const n = sendQueries(queries, 0);
        node.status({ fill: 'blue', shape: 'dot', text: `read all: ${n} downlink${n > 1 ? 's' : ''} · ${stamp()}` });
        const check = () => {
          readCheck = null;
          const got = discovery.answeredSince(meter.devEui, since);
          const missing = queries.filter((q) => !got.has(q.item));
          const answered = `${queries.length - missing.length}/${queries.length} answered`;
          if (!missing.length) {
            node.status({ fill: 'green', shape: 'dot', text: `read all: ${answered} · ${stamp()}` });
          } else if (attempt >= retries) {
            node.status({ fill: 'yellow', shape: 'dot', text: `read all: ${answered} · ${stamp()}` });
            node.warn(`No answer from ${meter.name} to ${missing.map((q) => q.item).join(', ')} after ${retries} retr${retries === 1 ? 'y' : 'ies'}.`);
          } else {
            attempt += 1;
            sendQueries(missing, attempt);
            node.status({ fill: 'blue', shape: 'dot', text: `read all: ${answered} · retry ${attempt} · ${stamp()}` });
            readCheck = later(check, queueSeconds() + retrySeconds);
          }
        };
        readCheck = later(check, queueSeconds() + retrySeconds);
      };
      try {
        const action = msg.action === 'read' || msg.action === 'write' ? msg.action : defaultAction;

        if (action === 'read') {
          readAll();
          done();
          return;
        }

        const settings = normalizeSettings(deepMerge(config.settings || {}, msg.settings));
        const all = encodeSettings(settings);
        if (!all.length) throw new Error('nothing to write: tick "include this section when writing" on at least one tab (and, for CT, at least one group)');

        let entries = all;
        let skipped = 0;
        if (changesOnly && msg.force !== true) {
          const snap = discovery.getSnapshot(meter.devEui);
          const fresh = discovery.answeredSince(meter.devEui, Date.now() - trustMs);
          const diff = diffSettings(settings, snap && snap.settings, fresh);
          entries = diff.send;
          skipped = diff.same.length;
        }
        if (!entries.length) {
          node.status({ fill: 'green', shape: 'ring', text: `no changes: all ${all.length} settings match the meter · ${stamp()}` });
          done();
          return;
        }
        // Until the read-back answers, the old answers for these settings prove nothing.
        discovery.forgetAnswers(meter.devEui, entries.map(confirmQuery).filter(Boolean));

        const warnings = settings.ct.include
          ? settings.ct.groups.map((g, i) => (g.write && expectedRanges(g).includes(5) ? 'ABCD'[i] : '')).filter(Boolean)
          : [];
        if (warnings.length) {
          node.warn(`Group ${warnings.join(', ')} uses range 5 (4000 A Rogowski). Some firmware (seen on v1.1) ignores this over LoRaWAN; set it with Milesight ToolBox if the readback still shows the old range.`);
        }

        const packs = pack(entries, maxBytes);
        const out = packs.map((p) => {
          const dl = toDownlink(meter, p.bytes, link);
          dl.cth01 = { action: 'write', items: p.items, hex: toHex(p.bytes) };
          return dl;
        });
        enqueue(out, send);
        const skippedText = skipped ? `, ${skipped} unchanged skipped` : '';
        node.status({ fill: 'green', shape: 'dot', text: `sent ${entries.length} settings in ${out.length} downlink${out.length > 1 ? 's' : ''}${skippedText} · ${stamp()}` });

        if (followSeconds > 0) {
          later(readAll, queueSeconds() + followSeconds);
        }
        done();
      } catch (err) {
        node.status({ fill: 'red', shape: 'ring', text: err.message.slice(0, 60) });
        done(err);
      }
    });

    node.on('close', () => {
      if (pumping) clearTimeout(pumping);
      pumping = null;
      queue.length = 0;
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    });
  }

  RED.nodes.registerType('cth01-settings', Cth01SettingsNode);
};
