'use strict';

const { normalizeMeter } = require('../lib/model');
const discovery = require('../lib/discovery');

module.exports = function (RED) {
  function Cth01MeterNode(config) {
    RED.nodes.createNode(this, config);
    this.meter = normalizeMeter(config);
  }

  RED.nodes.registerType('cth01-meter', Cth01MeterNode);

  // Devices seen by any cth01-loads node since the last restart, for the editor's pick list.
  RED.httpAdmin.get('/cth01-meter/devices', RED.auth.needsPermission('cth01-meter.read'), (req, res) => {
    res.json(discovery.list());
  });
};
