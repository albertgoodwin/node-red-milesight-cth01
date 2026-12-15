'use strict';

const { normalizeMeter } = require('../lib/model');

// Split-phase group: channels 1+2 (L1, L2) form one load, keyed on channel 1.
const splitPhase = (key, label) => ({ layout: 'split', channels: [{ key, label }, {}, {}] });

// No other loads in a group.
const empty = () => ({ layout: 'single', channels: [] });

// The example site: A is the main, B and C are subs, D sits inside zone 3 and is not subtracted.
function exampleMeter(overrides) {
  return normalizeMeter(Object.assign({
    name: 'Example CTH01',
    devEui: '24e1240000000001',
    applicationId: '00000000-0000-4000-8000-000000000001',
    groups: [
      splitPhase('site_main', 'Main'),
      splitPhase('site_sub1', 'Sub 1'),
      splitPhase('site_sub2', 'Sub 2'),
      splitPhase('site_load_d', 'Load D')
    ],
    virtualLoads: [{ key: 'site_zone3', label: 'Zone 3', members: '+ site_main - site_sub1 - site_sub2' }]
  }, overrides || {}));
}

// An uplink frame built from decoder objects, with the fixture's device info.
function frame(object) {
  const uplink = require('./fixtures/uplink-split-phase.json');
  return { time: uplink.time, deviceInfo: uplink.deviceInfo, object };
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

module.exports = { exampleMeter, splitPhase, empty, frame, clone };
