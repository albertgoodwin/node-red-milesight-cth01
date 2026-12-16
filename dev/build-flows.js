'use strict';
// Generates dev/flows.json (the starting flow for `npm run dev`). Run: node dev/build-flows.js
const fs = require('fs');
const path = require('path');
const tab = 'dev_tab';
let y = 0;
const at = (x, row) => ({ z: tab, x, y: 80 + row * 60 });
const nodes = [
  { id: tab, type: 'tab', label: 'CTH01 dev', disabled: false, info: 'Replays captured uplinks into the cth01 processor. Downlinks go to debug only.' },
  { id: 'dev_note', type: 'comment', ...at(220, 0), name: 'Click an inject, or drop ChirpStack uplink JSON into .dev/captures/', info: 'Files can hold one uplink or an array of uplinks. The meter config is "Dev CTH01" (DevEUI 24e1240000000001, the fixtures\' DevEUI). Change its DevEUI to replay your own captures.' },
  { id: 'dev_fx1', type: 'inject', ...at(200, 1), name: 'fixture: split-phase', props: [{ p: 'filename', v: 'test/fixtures/uplink-split-phase.json', vt: 'str' }], repeat: '', once: false, topic: '', wires: [['dev_read']] },
  { id: 'dev_fx2', type: 'inject', ...at(200, 2), name: 'fixture: power/energy/pf', props: [{ p: 'filename', v: 'test/fixtures/uplink-power-energy-pf.json', vt: 'str' }], repeat: '', once: false, topic: '', wires: [['dev_read']] },
  { id: 'dev_watch', type: 'watch', ...at(190, 3), name: '.dev/captures', files: '.dev/captures', recursive: '', wires: [['dev_isfile']] },
  { id: 'dev_isfile', type: 'switch', ...at(380, 3), name: 'new file', property: 'type', propertyType: 'msg', rules: [{ t: 'eq', v: 'file', vt: 'str' }], checkall: 'true', repair: false, outputs: 1, wires: [['dev_read']] },
  { id: 'dev_read', type: 'file in', ...at(560, 1), name: '', filename: 'filename', filenameType: 'msg', format: 'utf8', chunk: false, sendError: false, encoding: 'none', allProps: false, wires: [['dev_json']] },
  { id: 'dev_json', type: 'json', ...at(710, 1), name: '', property: 'payload', action: 'obj', pretty: false, wires: [['dev_each']] },
  { id: 'dev_each', type: 'function', ...at(880, 1), name: 'one uplink per msg', func: "const list = Array.isArray(msg.payload) ? msg.payload : [msg.payload];\nreturn [list.map((p) => ({ payload: p, filename: msg.filename }))];", outputs: 1, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], wires: [['dev_loads']] },
  { id: 'dev_loads', type: 'cth01-processor', ...at(1080, 1), name: '', meters: 'all', meterIds: [], window: 60, req_kw: true, req_kwh_fwd: true, req_a: false, req_v: false, req_pf: false, history: 'separate', wires: [['dev_dbg_loads'], ['dev_dbg_rb'], ['dev_dbg_inc']] },
  { id: 'dev_dbg_loads', type: 'debug', ...at(1320, 0.5), name: 'loads', active: true, tosidebar: true, console: false, tostatus: false, complete: 'true', targetType: 'full', statusVal: '', statusType: 'auto', wires: [] },
  { id: 'dev_dbg_rb', type: 'debug', ...at(1320, 1.3), name: 'settings / mode', active: true, tosidebar: true, console: false, tostatus: false, complete: 'payload', targetType: 'msg', statusVal: '', statusType: 'auto', wires: [] },
  { id: 'dev_dbg_inc', type: 'debug', ...at(1320, 2.1), name: 'incomplete', active: true, tosidebar: true, console: false, tostatus: false, complete: 'payload', targetType: 'msg', statusVal: '', statusType: 'auto', wires: [] },
  { id: 'dev_go_read', type: 'inject', ...at(200, 5), name: 'read all settings', props: [{ p: 'action', v: 'read', vt: 'str' }], repeat: '', once: false, topic: '', wires: [['dev_settings']] },
  { id: 'dev_go_write', type: 'inject', ...at(200, 6), name: 'write settings', props: [], repeat: '', once: false, topic: '', wires: [['dev_settings']] },
  { id: 'dev_settings', type: 'cth01-settings', ...at(420, 5.5), name: '', meter: 'dev_meter', action: 'write', fPort: 85, confirmed: false, maxBytes: 8, gap: 10, retries: 3, retryDelay: 30, follow: true, followDelay: 10,
    settings: { ct: { include: true, groups: [
      { write: true, sensor: 'rogowski', mode: 'single', channels: [{ range: 5, direction: 0 }, { range: 5, direction: 0 }, { range: 0, direction: 0 }] },
      { write: true, sensor: 'ct', mode: 'single', channels: [{ range: 2, direction: 0 }, { range: 2, direction: 0 }, { range: 0, direction: 0 }] },
      { write: true, sensor: 'ct', mode: 'single', channels: [{ range: 2, direction: 0 }, { range: 2, direction: 0 }, { range: 0, direction: 0 }] },
      { write: true, sensor: 'ct', mode: 'single', channels: [{ range: 1, direction: 0 }, { range: 1, direction: 0 }, { range: 0, direction: 0 }] }
    ] } },
    wires: [['dev_dbg_dl']] },
  { id: 'dev_go_cmd', type: 'inject', ...at(200, 7), name: 'report now', props: [], repeat: '', once: false, topic: '', wires: [['dev_command']] },
  { id: 'dev_command', type: 'cth01-command', ...at(420, 7), name: '', meter: 'dev_meter', command: 'report', allowDestructive: false, fPort: 85, confirmed: false, wires: [['dev_dbg_dl']] },
  { id: 'dev_dbg_dl', type: 'debug', ...at(680, 6), name: 'downlinks (not sent)', active: true, tosidebar: true, console: false, tostatus: false, complete: 'true', targetType: 'full', statusVal: '', statusType: 'auto', wires: [] },
  { id: 'dev_meter', type: 'cth01-meter', name: 'Dev CTH01', devEui: '24e1240000000001', applicationId: '00000000-0000-4000-8000-000000000001', service: 'split-240',
    groups: [['main', 'Main'], ['sub_1', 'Sub 1'], ['sub_2', 'Sub 2'], ['load_d', 'Load D']].map(([key, label]) => ({
      layout: 'split', channels: [{ key, label }, { key: '', label: '' }, { key: '', label: '' }]
    })),
    virtualLoads: [{ key: 'zone_3', label: 'Zone 3', members: [{ load: 'main', sign: 1 }, { load: 'sub_1', sign: -1 }, { load: 'sub_2', sign: -1 }] }],
    applicationName: 'energy_meters', tenantName: '', location: '' }
];
fs.writeFileSync(path.join(__dirname, 'flows.json'), JSON.stringify(nodes, null, 2) + '\n');
console.log('wrote dev/flows.json');
