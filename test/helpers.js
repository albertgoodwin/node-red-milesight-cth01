'use strict';

const { normalizeMeter } = require('../lib/model');

// Split-phase group: channels 1+2 (L1, L2) form one load, channel 3 unused.
const splitPhase = (sensor, range, key, label) => ({
  sensor,
  layout: 'split',
  channels: [{ range, direction: 0, key, label }, { range, direction: 0 }, { range: 0, direction: 0 }]
});

// The example site: A is the main (4000 A Rogowski), B and C are subs (300 A CTs),
// D (100 A CT) sits inside zone 3 and is not subtracted.
function exampleMeter(overrides) {
  return normalizeMeter(Object.assign({
    name: 'Example CTH01',
    devEui: '24e1240000000001',
    applicationId: '00000000-0000-4000-8000-000000000001',
    groups: [
      splitPhase('rogowski', 5, 'site_main', 'Main'),
      splitPhase('ct', 2, 'site_sub1', 'Sub 1'),
      splitPhase('ct', 2, 'site_sub2', 'Sub 2'),
      splitPhase('ct', 1, 'site_load_d', 'Load D')
    ],
    virtualLoads: [{ key: 'site_zone3', label: 'Zone 3', members: '+ site_main - site_sub1 - site_sub2' }]
  }, overrides || {}));
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

module.exports = { exampleMeter, clone };
