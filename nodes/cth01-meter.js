'use strict';

const { normalizeMeter } = require('../lib/model');
const discovery = require('../lib/discovery');

module.exports = function (RED) {
  function Cth01MeterNode(config) {
    RED.nodes.createNode(this, config);
    discovery.useStore(this.context().global);
    this.meter = normalizeMeter(config);
  }

  RED.nodes.registerType('cth01-meter', Cth01MeterNode);

  // Devices seen by any cth01 processor (kept across restarts with a file-backed context store), for the pick list.
  RED.httpAdmin.get('/cth01-meter/devices', RED.auth.needsPermission('cth01-meter.read'), (req, res) => {
    res.json(discovery.list());
  });

  // The latest settings reply from a device, for the write-settings editor's "copy from meter" button.
  RED.httpAdmin.get('/cth01-meter/settings/:devEui', RED.auth.needsPermission('cth01-meter.read'), (req, res) => {
    const s = discovery.getSettings(req.params.devEui);
    const snap = discovery.getSnapshot(req.params.devEui);
    if (!s && !snap) return res.status(404).json({ error: 'no settings reply seen from this meter yet' });
    res.json({
      at: (snap && snap.at) || s.at,
      groups: s ? s.groups : {},
      wiring: s ? s.wiring : null,
      settings: snap ? snap.settings : {}
    });
  });
};
