'use strict';

const { normalizeMeter } = require('../lib/model');

const ch = (leg) => ({ leg, direction: 0 });
const splitPhase = (sensor, range) => ({ sensor, range, type: 0, channels: [ch('L1'), ch('L2'), ch('unused')] });

// The example site: A is the main (4000 A Rogowski), B and C are subs (300 A CTs),
// D (100 A CT) sits inside zone 3 and is not subtracted.
function exampleMeter(overrides) {
  return normalizeMeter(Object.assign({
    name: 'Example CTH01',
    devEui: '24e1240000000001',
    applicationId: '00000000-0000-4000-8000-000000000001',
    groups: [splitPhase('rogowski', 5), splitPhase('ct', 2), splitPhase('ct', 2), splitPhase('ct', 1)],
    voltages: [{ leg: 'L1' }, { leg: 'L2' }, { leg: 'unused' }],
    loads: [
      { key: 'site_main', label: 'Main', role: 'main', channels: ['A1', 'A2'] },
      { key: 'site_sub1', label: 'Sub 1', role: 'sub', channels: 'B1, B2' },
      { key: 'site_sub2', label: 'Sub 2', role: 'sub', channels: ['C1', 'C2'] },
      { key: 'site_load_d', label: 'Load D', role: 'circuit', channels: ['D1', 'D2'] }
    ],
    virtualLoads: [{ key: 'site_zone3', label: 'Zone 3', members: '+ site_main - site_sub1 - site_sub2' }]
  }, overrides || {}));
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

module.exports = { exampleMeter, clone };
