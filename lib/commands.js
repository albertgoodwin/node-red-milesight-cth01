'use strict';

const { normalizeCt, normalizeCtGroup, GROUP_LETTERS } = require('./model');
const { encodeCtGroup } = require('./encode');

// Downlink encoder and settings-reply parser for the Milesight CTH01.
// Byte layouts follow Milesight's official decoder (chirpstack_codec/Milesight_CTH01.js), which parses the
// real meter's replies, and the user guide's worked examples. Differences from the guide:
//   - 0x69 (current interface C): the guide's example is 11 bytes and its table says 1+10; both match the
//     decoder's layout (type, then 3 x direction + uint16 range), which is what encodeCtGroup writes.
//   - 0xef result codes: the guide lists 0, 5, 7, 10; the decoder lists 0-9 (see ACK_TEXT). The decoder wins.
//   - 0x61 byte 1 is a unit (0 = seconds, 1 = minutes) in the decoder; the guide fixes it at 01. Minutes are sent.
//   - 0xc7: the guide says "INT16/60"; the decoder returns the raw INT16 as minutes. Minutes are used.
//   - 0x7b has no channel byte (decoder and guide agree); 0x79/0x7a carry one.

// bit order of 0x6c (guide bit -> settings key -> decoder report_enable key)
const REPORT_ITEMS = [
  ['temperature', 'temperature'],
  ['current', 'current'],
  ['voltage', 'voltage'],
  ['pf', 'power_factor'],
  ['active_power', 'active_power'],
  ['reactive_power', 'reactive_power'],
  ['apparent_power', 'apparent_power'],
  ['import_energy', 'forward_active_energy'],
  ['export_energy', 'reverse_active_energy'],
  ['import_reactive_energy', 'forward_reactive_energy'],
  ['export_reactive_energy', 'reverse_reactive_energy'],
  ['apparent_energy', 'apparent_energy'],
  ['thdi', 'thdi'],
  ['thdv', 'thdv'],
  ['unbalance', 'voltage_unbalance']
];

// Result codes of the 0xef acknowledgement (from the decoder's comment)
const ACK_TEXT = [
  'success',
  'unknown',
  'error order',
  'error password',
  'error read params',
  'error write params',
  'error read',
  'error write',
  'error read apply',
  'error write apply',
  'association error' // 10: in the guide's list, not the decoder's
];

const COMMANDS = {
  reboot: { label: 'Reboot the meter', destructive: false },
  rejoin: { label: 'Rejoin the network', destructive: false },
  report: { label: 'Send a report now', destructive: false },
  'sync-time': { label: 'Synchronize time from the network server', destructive: false },
  'clear-energy': { label: 'Clear total energy', destructive: true },
  'clear-history': { label: 'Clear stored history', destructive: true },
  'history-point': { label: 'Retrieve history near a time', destructive: false },
  'history-range': { label: 'Retrieve history for a time range', destructive: false },
  'stop-history': { label: 'Stop history retrieval', destructive: false }
};

// Command ids the meter answers to an 0xef query (ef, length of id, id), as the decoder decodes the reply.
// 0x77-0x7a take a channel byte after the id; 0xc5 takes a sub-command 0-3.
const QUERYABLE = [
  0x61, 0x64, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x6b, 0x6c, 0x6d,
  0x76, 0x77, 0x78, 0x79, 0x7a, 0x7b, 0x7c, 0xc5, 0xc6, 0xc7, 0xda
];
const CHANNEL_QUERIES = { 0x77: 12, 0x78: 3, 0x79: 12, 0x7a: 3 };

// --- helpers -------------------------------------------------------------------------------------------

function clampNum(v, min, max, def, round) {
  let n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) n = def;
  if (round !== false) n = Math.round(n);
  return Math.min(max, Math.max(min, n));
}

const bool = (v, def) => (v === undefined || v === null ? !!def : v === true || v === 1 || v === '1' || v === 'true');
const u16 = (n) => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const i16 = (n) => u16(n & 0xffff);

function toArr(v) {
  return Array.isArray(v) ? v : [];
}

// --- normalize -----------------------------------------------------------------------------------------

function normalizeDstEdge(e, def) {
  e = e || {};
  return {
    month: clampNum(e.month, 1, 12, def.month),
    week: clampNum(e.week, 1, 5, def.week),
    weekday: clampNum(e.weekday, 1, 7, def.weekday),
    minute: clampNum(e.minute, 0, 1439, def.minute)
  };
}

function normalizeAlarm(a, def, limits) {
  a = a || {};
  return {
    enable: bool(a.enable),
    condition: clampNum(a.condition, 0, 4, def.condition),
    min: clampNum(a.min, limits.min, limits.max, def.min, limits.round),
    max: clampNum(a.max, limits.min, limits.max, def.max, limits.round)
  };
}

function normalizeThd(a) {
  a = a || {};
  return { enable: bool(a.enable), max: clampNum(a.max, 1, 100, 100) };
}

function cleanName(v) {
  return String(v === undefined || v === null ? '' : v).replace(/[^\x20-\x7e]/g, '').slice(0, 13);
}

function normalizeSettings(s) {
  s = s || {};
  const ct = s.ct || {};
  const wiring = s.wiring || {};
  const rep = s.reporting || {};
  const sto = s.storage || {};
  const time = s.time || {};
  const dst = time.dst || {};
  const mon = time.monthly || {};
  const cal = s.calibration || {};
  const calT = cal.temperature || {};
  const al = s.alarms || {};
  const glob = al.global || {};
  const dev = s.device || {};

  const items = {};
  for (const [key] of REPORT_ITEMS) items[key] = bool(rep.items && rep.items[key], true);

  const aTemp = { min: -20, max: 100, round: false };
  const aInt = { min: -32768, max: 32767 };
  const dis = { condition: 0, min: 0, max: 0 };
  const alarmList = (list, n, limits) => Array.from({ length: n }, (_, i) => normalizeAlarm(toArr(list)[i], dis, limits));
  const thdList = (list, n) => Array.from({ length: n }, (_, i) => normalizeThd(toArr(list)[i]));

  return {
    ct: { include: bool(ct.include), groups: normalizeCt(ct.groups) },
    wiring: { include: bool(wiring.include), value: wiring.value === 'three-wire' ? 'three-wire' : 'four-wire' },
    reporting: {
      include: bool(rep.include),
      sendInterval: bool(rep.sendInterval, true),
      sendItems: bool(rep.sendItems, true),
      interval: clampNum(rep.interval, 1, 1440, 10),
      items
    },
    storage: {
      include: bool(sto.include),
      storage: bool(sto.storage),
      retransmission: bool(sto.retransmission),
      retransmissionInterval: clampNum(sto.retransmissionInterval, 120, 1200, 600),
      retrievalInterval: clampNum(sto.retrievalInterval, 120, 1200, 120)
    },
    time: {
      include: bool(time.include),
      timezone: clampNum(time.timezone, -720, 840, 0),
      dst: {
        enable: bool(dst.enable),
        bias: clampNum(dst.bias, 1, 120, 60),
        start: normalizeDstEdge(dst.start, { month: 3, week: 2, weekday: 7, minute: 120 }),
        end: normalizeDstEdge(dst.end, { month: 11, week: 1, weekday: 7, minute: 120 })
      },
      monthly: {
        day: clampNum(mon.day, 1, 28, 1),
        hour: clampNum(mon.hour, 0, 23, 0),
        minute: clampNum(mon.minute, 0, 59, 0)
      }
    },
    calibration: {
      include: bool(cal.include),
      temperature: {
        enable: bool(calT.enable),
        value: Math.round(clampNum(calT.value, -120, 120, 0, false) * 100) / 100
      }
    },
    alarms: {
      include: bool(al.include),
      temperature: normalizeAlarm(al.temperature, dis, aTemp),
      current: alarmList(al.current, 12, aInt),
      voltage: alarmList(al.voltage, 3, aInt),
      thdi: thdList(al.thdi, 12),
      thdv: thdList(al.thdv, 3),
      unbalance: normalizeThd(al.unbalance),
      global: {
        interval: clampNum(glob.interval, 1, 1440, 10),
        times: clampNum(glob.times, 1, 1000, 1),
        dismiss: bool(glob.dismiss)
      }
    },
    device: { include: bool(dev.include), bluetoothName: cleanName(dev.bluetoothName) }
  };
}

// --- encode --------------------------------------------------------------------------------------------

function encodeSettings(settings) {
  const s = normalizeSettings(settings);
  const out = [];
  const add = (section, item, bytes) => out.push({ section, item, bytes });

  if (s.ct.include) {
    s.ct.groups.forEach((g, i) => {
      if (g.write) add('ct', GROUP_LETTERS[i], encodeCtGroup(i + 1, g));
    });
  }

  if (s.wiring.include) add('wiring', 'wiring', [0x66, s.wiring.value === 'three-wire' ? 1 : 0]);

  if (s.reporting.include) {
    if (s.reporting.sendInterval) add('reporting', 'interval', [0x61, 0x01, ...u16(s.reporting.interval)]);
    if (s.reporting.sendItems) {
      let mask = 0;
      REPORT_ITEMS.forEach(([key], bit) => {
        if (s.reporting.items[key]) mask |= 1 << bit;
      });
      add('reporting', 'items', [0x6c, ...u16(mask)]);
    }
  }

  if (s.storage.include) {
    const st = s.storage;
    add('storage', 'storage', [0xc5, 0x00, st.storage ? 1 : 0]);
    add('storage', 'retransmission', [0xc5, 0x01, st.retransmission ? 1 : 0]);
    add('storage', 'retransmissionInterval', [0xc5, 0x02, ...u16(st.retransmissionInterval)]);
    add('storage', 'retrievalInterval', [0xc5, 0x03, ...u16(st.retrievalInterval)]);
  }

  if (s.time.include) {
    const t = s.time;
    add('time', 'timezone', [0xc7, ...i16(t.timezone)]);
    const edge = (e) => [e.month, (e.week << 4) | e.weekday, ...u16(e.minute)];
    add('time', 'dst', [0xc6, t.dst.enable ? 1 : 0, t.dst.bias, ...edge(t.dst.start), ...edge(t.dst.end)]);
    add('time', 'monthly', [0x6d, t.monthly.day, t.monthly.hour, t.monthly.minute]);
  }

  if (s.calibration.include) {
    const c = s.calibration.temperature;
    add('calibration', 'temperature', [0x6b, c.enable ? 1 : 0, ...i16(Math.round(c.value * 100))]);
  }

  if (s.alarms.include) {
    const a = s.alarms;
    const full = (id, x, channel) => {
      const b = [id];
      if (channel !== undefined) b.push(channel);
      b.push(x.enable ? 1 : 0, x.enable ? x.condition : 0, ...i16(x.min), ...i16(x.max));
      return b;
    };
    add('alarms', 'temperature', [
      0x76, a.temperature.enable ? 1 : 0, a.temperature.enable ? a.temperature.condition : 0,
      ...i16(Math.round(a.temperature.min * 100)), ...i16(Math.round(a.temperature.max * 100))
    ]);
    a.current.forEach((x, i) => add('alarms', 'current' + (i + 1), full(0x77, x, i)));
    a.voltage.forEach((x, i) => add('alarms', 'voltage' + (i + 1), full(0x78, x, i)));
    const thd = (id, x, channel) => {
      const b = [id];
      if (channel !== undefined) b.push(channel);
      b.push(x.enable ? 1 : 0, 0x02, 0x00, 0x00, ...u16(x.max));
      return b;
    };
    a.thdi.forEach((x, i) => add('alarms', 'thdi' + (i + 1), thd(0x79, x, i)));
    a.thdv.forEach((x, i) => add('alarms', 'thdv' + (i + 1), thd(0x7a, x, i)));
    add('alarms', 'unbalance', thd(0x7b, a.unbalance));
    add('alarms', 'global', [0x7c, ...u16(a.global.interval), ...u16(a.global.times), a.global.dismiss ? 1 : 0]);
  }

  if (s.device.include) {
    const name = s.device.bluetoothName;
    if (!name) throw new Error('Bluetooth name must be 1-13 ASCII characters');
    add('device', 'bluetoothName', [0x64, name.length, ...Buffer.from(name, 'ascii')]);
  }

  return out;
}

function intArg(v, min, max, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be an integer ${min}-${max}`);
  return n;
}

function timeArg(v, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(label + ' must be a unix time in seconds');
  return n;
}

function encodeCommand(name, args) {
  args = args || {};
  switch (name) {
    case 'reboot': return [0xbe];
    case 'rejoin': return [0xb6];
    case 'report': return [0xb9];
    case 'sync-time': return [0xb8];
    case 'clear-energy': return [0x5f, intArg(args.channel === undefined ? 0 : args.channel, 0, 12, 'channel')];
    case 'clear-history': return [0x5e, intArg(args.type, 0, 3, 'type')];
    case 'stop-history': return [0x5d, intArg(args.type, 0, 3, 'type')];
    case 'history-point':
      return [0x5b, intArg(args.type, 0, 3, 'type'), ...u32(timeArg(args.time, 'time'))];
    case 'history-range': {
      const start = timeArg(args.start, 'start');
      const end = timeArg(args.end, 'end');
      if (end < start) throw new Error('end must not be before start');
      return [0x5c, intArg(args.type, 0, 3, 'type'), ...u32(start), ...u32(end)];
    }
    default:
      throw new Error('unknown command: ' + name);
  }
}

// What a CTH01 on firmware v1.1 answers, probed on a real meter (2026-12-15):
// - There is no read-all downlink. 0xEE appears only in the meter's basic-information uplink after a reset
//   (the device asking the server for its configuration), so a read is one 0xEF query per item.
// - 0x77-0x7a need a channel byte; without one the meter answers "unknown".
// - 0x60 and 0x63 answer "unknown". 0x61, 0xc6, 0xc5 00 and 0xc5 02 never answered. 0x64 answers with the
//   device-info frame but no Bluetooth name. These are left out of the read.
// - An "unknown" item stops the rest of its downlink. Downlinks of two queries (8 bytes), sent 10 s apart and
//   re-sent when unanswered, got all 45 answered; bigger ones were answered far less often.
const READ_SINGLE = [0x66, 0x67, 0x68, 0x69, 0x6a, 0x6b, 0x6c, 0x6d, 0x76, 0x7b, 0x7c, 0xc7, 0xda];
const READ_STORAGE = [1, 3];

// Which read queries a decoded reply answers, as readQueries() item ids ('67', 'c501', '7705').
const ANSWER_KEYS = {
  voltage_interface: '66', current_interface1: '67', current_interface2: '68', current_interface3: '69',
  current_interface4: '6a', temperature_calibration_settings: '6b', report_enable: '6c',
  month_statistics_settings: '6d', temperature_alarm_settings: '76', voltage_unbalance_alarm_settings: '7b',
  alarm_global_settings: '7c', time_zone: 'c7', version: 'da'
};
const ANSWER_CHANNELS = { current_alarm_settings: '77', voltage_alarm_settings: '78', thdi_alarm_settings: '79', thdv_alarm_settings: '7a' };
const STORAGE_SUBS = { enable: 'c500', retransmission_enable: 'c501', retransmission_interval: 'c502', retrieval_interval: 'c503' };

function answeredQueries(object) {
  const out = [];
  if (!object || typeof object !== 'object') return out;
  for (const [key, id] of Object.entries(ANSWER_KEYS)) if (object[key] !== undefined) out.push(id);
  for (const [key, id] of Object.entries(ANSWER_CHANNELS)) {
    for (const item of [].concat(object[key] || [])) {
      if (item && Number.isInteger(item.channel)) out.push(id + item.channel.toString(16).padStart(2, '0'));
    }
  }
  const storage = object.data_storage_settings;
  if (storage && typeof storage === 'object') {
    for (const [field, id] of Object.entries(STORAGE_SUBS)) if (storage[field] !== undefined) out.push(id);
  }
  return out;
}

function readQueries() {
  const out = READ_SINGLE.map((id) => ({ section: 'query', item: id.toString(16), bytes: encodeQuery([id]) }));
  for (const sub of READ_STORAGE) out.push({ section: 'query', item: 'c50' + sub, bytes: encodeQuery([[0xc5, sub]]) });
  for (const [id, n] of Object.entries(CHANNEL_QUERIES)) {
    for (let ch = 0; ch < n; ch++) {
      out.push({ section: 'query', item: Number(id).toString(16) + ch.toString(16).padStart(2, '0'), bytes: encodeQuery([[Number(id), ch]]) });
    }
  }
  return out;
}

// items: ids as numbers (0x61), hex strings ('61', 'c503', '7704') or byte arrays. Gives ef <len> <id...> per item.
function encodeQuery(items) {
  const bytes = [];
  for (const item of toArr(items)) {
    let id;
    if (typeof item === 'number') id = [item];
    else if (Array.isArray(item)) id = item.map(Number);
    else if (/^([0-9a-f]{2}){1,2}$/i.test(String(item))) id = Array.from(Buffer.from(String(item), 'hex'));
    else throw new Error('invalid query item: ' + item);
    if (!QUERYABLE.includes(id[0])) throw new Error('not queryable: 0x' + Number(id[0]).toString(16));
    if (id.length > 2 || id.some((b) => !(b >= 0 && b <= 255))) throw new Error('invalid query item: ' + item);
    if (id[0] === 0xc5) {
      if (id.length !== 2 || id[1] > 3) throw new Error('0xc5 query needs a sub-command 0-3');
    } else if (CHANNEL_QUERIES[id[0]]) {
      if (id.length === 2 && !(id[1] < CHANNEL_QUERIES[id[0]])) throw new Error('channel out of range');
    } else if (id.length !== 1) {
      throw new Error('this query takes no argument: 0x' + id[0].toString(16));
    }
    bytes.push(0xef, id.length, ...id);
  }
  return bytes;
}

// --- parse ---------------------------------------------------------------------------------------------

// Decoder property names (as the 0xef reply reports them) -> command id bytes
const ID_BY_NAME = {
  collection_interval: [0x60], reporting_interval: [0x61], temperature_unit: [0x63], bluetooth_name: [0x64],
  voltage_interface: [0x66], current_interface1: [0x67], current_interface2: [0x68], current_interface3: [0x69],
  current_interface4: [0x6a], temperature_calibration_settings: [0x6b], report_enable: [0x6c],
  month_statistics_settings: [0x6d], temperature_alarm_settings: [0x76], current_alarm_settings: [0x77],
  voltage_alarm_settings: [0x78], thdi_alarm_settings: [0x79], thdv_alarm_settings: [0x7a],
  voltage_unbalance_alarm_settings: [0x7b], alarm_global_settings: [0x7c], time_zone: [0xc7],
  daylight_saving_time: [0xc6], data_storage_settings: [0xc5], version: [0xda], reboot: [0xbe],
  reconnect: [0xb6], query_device_status: [0xb9], synchronize_time: [0xb8], reset_energy: [0x5f],
  clear_data: [0x5e], retrieve_historical_data_by_time: [0x5b], retrieve_historical_data_by_time_range: [0x5c],
  stop_historical_data_retrieval: [0x5d], set_time: [0xb7]
};
const STORAGE_SUB = { enable: 0, retransmission_enable: 1, retransmission_interval: 2, retrieval_interval: 3 };

function ackId(name) {
  if (typeof name !== 'string') return null;
  const [base, suffix] = name.split(/\.(.+)/);
  let bytes = ID_BY_NAME[base];
  if (!bytes) return null;
  if (base === 'data_storage_settings' && suffix !== undefined) {
    if (!(suffix in STORAGE_SUB)) return null;
    bytes = [0xc5, STORAGE_SUB[suffix]];
  } else if (suffix !== undefined && /^\d+$/.test(suffix)) {
    bytes = [bytes[0], Number(suffix)];
  }
  return Buffer.from(bytes).toString('hex');
}

function parseAck(a) {
  const result = Number(a && a.result);
  return {
    command: ackId(a && a.id),
    name: a && a.id ? a.id : null,
    result,
    ok: result === 0,
    text: ACK_TEXT[result] || 'unknown result ' + result
  };
}

function parseAlarm(a) {
  return {
    enable: !!a.enable,
    condition: a.threshold_condition,
    min: a.threshold_min,
    max: a.threshold_max
  };
}

function parseSettingsReply(object) {
  const o = object || {};
  const settings = {};
  const sect = (name) => settings[name] || (settings[name] = { include: true });
  const has = (v) => v !== undefined && v !== null;

  // group arrays hold null for groups / channels the reply did not mention
  const groups = [null, null, null, null];
  [1, 2, 3, 4].forEach((n) => {
    const ci = o['current_interface' + n];
    if (!ci || !Array.isArray(ci.config)) return;
    const channels = [0, 1, 2].map((c) => {
      const ch = ci.config[c] || {};
      return { range: Number(ch.range) || 0, direction: Number(ch.direction) === 1 ? 1 : 0 };
    });
    groups[n - 1] = normalizeCtGroup({
      write: true,
      sensor: channels.some((c) => c.range === 5) ? 'rogowski' : 'ct',
      mode: Number(ci.type) === 1 ? 'three' : 'single',
      channels
    });
  });
  if (groups.some(Boolean)) sect('ct').groups = groups;

  if (has(o.voltage_interface)) sect('wiring').value = Number(o.voltage_interface) === 1 ? 'three-wire' : 'four-wire';

  const ri = o.reporting_interval;
  if (ri && typeof ri === 'object') {
    if (has(ri.minutes_of_time)) sect('reporting').interval = ri.minutes_of_time;
    else if (has(ri.seconds_of_time)) sect('reporting').interval = Math.ceil(ri.seconds_of_time / 60);
  }
  if (o.report_enable && typeof o.report_enable === 'object') {
    const items = {};
    for (const [key, decoderKey] of REPORT_ITEMS) {
      if (has(o.report_enable[decoderKey])) items[key] = !!o.report_enable[decoderKey];
    }
    sect('reporting').items = items;
  }

  const ds = o.data_storage_settings;
  if (ds && typeof ds === 'object') {
    const st = sect('storage');
    if (has(ds.enable)) st.storage = !!ds.enable;
    if (has(ds.retransmission_enable)) st.retransmission = !!ds.retransmission_enable;
    if (has(ds.retransmission_interval)) st.retransmissionInterval = ds.retransmission_interval;
    if (has(ds.retrieval_interval)) st.retrievalInterval = ds.retrieval_interval;
  }

  if (has(o.time_zone)) sect('time').timezone = o.time_zone;
  const d = o.daylight_saving_time;
  if (d && typeof d === 'object') {
    sect('time').dst = {
      enable: !!d.enable,
      bias: d.daylight_saving_time_offset,
      start: { month: d.start_month, week: d.start_week_num, weekday: d.start_week_day, minute: d.start_hour_min },
      end: { month: d.end_month, week: d.end_week_num, weekday: d.end_week_day, minute: d.end_hour_min }
    };
  }
  const m = o.month_statistics_settings;
  if (m && typeof m === 'object') sect('time').monthly = { day: m.day, hour: m.hour, minute: m.minute };

  const cal = o.temperature_calibration_settings;
  if (cal && typeof cal === 'object') {
    sect('calibration').temperature = { enable: !!cal.enable, value: cal.calibration_value };
  }

  const alarms = {};
  if (o.temperature_alarm_settings) alarms.temperature = parseAlarm(o.temperature_alarm_settings);
  for (const [key, field, n] of [['current', 'current_alarm_settings', 12], ['voltage', 'voltage_alarm_settings', 3]]) {
    if (!Array.isArray(o[field])) continue;
    const list = Array(n).fill(null);
    o[field].forEach((a) => {
      if (a && a.channel >= 0 && a.channel < n) list[a.channel] = parseAlarm(a);
    });
    alarms[key] = list;
  }
  for (const [key, field, n] of [['thdi', 'thdi_alarm_settings', 12], ['thdv', 'thdv_alarm_settings', 3]]) {
    if (!Array.isArray(o[field])) continue;
    const list = Array(n).fill(null);
    o[field].forEach((a) => {
      if (a && a.channel >= 0 && a.channel < n) list[a.channel] = { enable: !!a.enable, max: a.threshold_max };
    });
    alarms[key] = list;
  }
  const ub = o.voltage_unbalance_alarm_settings;
  if (ub && typeof ub === 'object') alarms.unbalance = { enable: !!ub.enable, max: ub.threshold_max };
  const ag = o.alarm_global_settings;
  if (ag && typeof ag === 'object') {
    alarms.global = { interval: ag.interval, times: ag.times, dismiss: !!ag.release_enable };
  }
  if (Object.keys(alarms).length) Object.assign(sect('alarms'), alarms);

  if (o.bluetooth_name && typeof o.bluetooth_name === 'object') {
    sect('device').bluetoothName = o.bluetooth_name.content;
  }

  return { settings, acks: toArr(o.ans).map(parseAck) };
}

// Partial settings over full ones: objects merge key by key, arrays element by element,
// null / undefined keep the base value.
function deepMerge(base, over) {
  if (over === undefined || over === null) return base;
  if (Array.isArray(over)) {
    const out = Array.isArray(base) ? base.slice() : [];
    over.forEach((v, i) => {
      out[i] = deepMerge(out[i], v);
    });
    return out;
  }
  if (typeof over === 'object') {
    const out = Object.assign({}, base && typeof base === 'object' && !Array.isArray(base) ? base : {});
    for (const [k, v] of Object.entries(over)) out[k] = deepMerge(out[k], v);
    return out;
  }
  return over;
}

// The read query whose answer confirms what a write entry set. null = the meter does not report it
// (firmware v1.1), so it can never be compared and is always written.
function confirmQuery(entry) {
  const { section, item } = entry;
  if (section === 'ct') return (0x67 + GROUP_LETTERS.indexOf(item)).toString(16);
  const fixed = {
    'wiring.wiring': '66', 'reporting.items': '6c', 'storage.retransmission': 'c501', 'storage.retrievalInterval': 'c503',
    'time.timezone': 'c7', 'time.monthly': '6d', 'calibration.temperature': '6b', 'alarms.temperature': '76',
    'alarms.unbalance': '7b', 'alarms.global': '7c'
  }[section + '.' + item];
  if (fixed) return fixed;
  const m = section === 'alarms' && /^(current|voltage|thdi|thdv)(\d+)$/.exec(item);
  if (m) {
    const id = { current: '77', voltage: '78', thdi: '79', thdv: '7a' }[m[1]];
    return id + (Number(m[2]) - 1).toString(16).padStart(2, '0');
  }
  return null;
}

// Splits a write into what differs from the meter and what can be skipped.
// snapshot: settings the meter reported (partial, as parseSettingsReply gives them).
// fresh: Set of query ids answered recently enough to trust.
// Returns { send, same, unknown } lists of encodeSettings entries; send includes unknown.
function diffSettings(settings, snapshot, fresh) {
  const want = normalizeSettings(settings);
  const entries = encodeSettings(want);
  // What the meter holds, with anything it has not reported filled from the wanted settings. Section and
  // group selection always come from the wanted settings.
  const held = normalizeSettings(deepMerge(want, snapshot || {}));
  for (const k of Object.keys(want)) if (held[k] && 'include' in want[k]) held[k].include = want[k].include;
  held.ct.groups.forEach((g, i) => { g.write = want.ct.groups[i].write; });
  held.reporting.sendInterval = want.reporting.sendInterval;
  held.reporting.sendItems = want.reporting.sendItems;
  if (held.device.include && !held.device.bluetoothName) held.device.bluetoothName = want.device.bluetoothName;
  const heldBytes = new Map(encodeSettings(held).map((e) => [e.section + '.' + e.item, e.bytes]));

  const send = [];
  const same = [];
  const unknown = [];
  for (const e of entries) {
    const q = confirmQuery(e);
    const h = heldBytes.get(e.section + '.' + e.item);
    if (!q || !fresh || !fresh.has(q) || !h) {
      unknown.push(e);
      send.push(e);
    } else if (h.length === e.bytes.length && h.every((b, i) => b === e.bytes[i])) {
      same.push(e);
    } else {
      send.push(e);
    }
  }
  return { send, same, unknown };
}

module.exports = {
  deepMerge,
  confirmQuery,
  diffSettings,
  normalizeSettings,
  encodeSettings,
  encodeCommand,
  encodeQuery,
  parseSettingsReply,
  COMMANDS,
  QUERYABLE,
  readQueries,
  answeredQueries,
  ACK_TEXT,
  REPORT_ITEMS
};
