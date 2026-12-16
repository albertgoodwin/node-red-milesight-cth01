'use strict';

// What the meter is doing, compared with the loads described in the meter config.
//   - groupModes: the mode of each group, read from the shape of an uplink
//   - parseReadback: CT settings and wiring from a settings reply (0xEF query)
//   - layoutIssues: loads the meter's settings make impossible or wrong

const { GROUP_LETTERS, RANGE_CODES, SERVICES, parseChannel, loadChannels } = require('./model');

// The decoder sends groupN_value (flattened to g<n>.tot.*) for a group in three-phase mode,
// and chan1..3 (g<n>.ch<c>.*) for a group in single-phase mode. Current is per channel in both.
const CHANNEL_ONLY = /^g([1-4])\.ch[1-3]\.(kw|kva|kvar|kwh_fwd|kwh_rev|kvarh_fwd|kvarh_rev|kvah|pf)$/;
const GROUP_VALUE = /^g([1-4])\.tot\./;

function groupModes(fields) {
  const modes = {};
  for (const key of Object.keys(fields || {})) {
    let m = GROUP_VALUE.exec(key);
    if (m) {
      modes[GROUP_LETTERS[m[1] - 1]] = 'three';
      continue;
    }
    m = CHANNEL_ONLY.exec(key);
    if (m && !modes[GROUP_LETTERS[m[1] - 1]]) modes[GROUP_LETTERS[m[1] - 1]] = 'single';
  }
  return modes;
}

// current_interface1..4: { type: 0 single-phase / 1 three-phase, config: [{ direction, range } x 3] }
function parseReadback(readback) {
  const out = { groups: {}, wiring: null };
  for (let g = 1; g <= 4; g++) {
    const rb = readback && readback['current_interface' + g];
    if (!rb || !Array.isArray(rb.config)) continue;
    const channels = rb.config.slice(0, 3).map((c) => {
      const range = Number(c && c.range) || 0;
      return { range, rangeLabel: RANGE_CODES[range] || 'unknown', direction: Number(c && c.direction) === 1 ? 'reverse' : 'forward' };
    });
    out.groups[GROUP_LETTERS[g - 1]] = {
      mode: Number(rb.type) === 1 ? 'three' : 'single',
      sensor: channels.some((c) => c.range === 5) ? 'rogowski' : 'ct',
      channels
    };
  }
  if (readback && readback.voltage_interface !== undefined) {
    out.wiring = Number(readback.voltage_interface) === 1 ? 'three-wire' : 'four-wire';
  }
  return out;
}

// Problems between the loads in the meter config and what the meter reports.
// modes: { A: 'single' | 'three', ... }; ranges (optional): { A: [range, range, range], ... }
function layoutIssues(meter, modes, ranges) {
  const issues = [];
  const used = loadChannels(meter);
  for (const [letter, mode] of Object.entries(modes || {})) {
    const n = GROUP_LETTERS.indexOf(letter) + 1;
    if (mode !== 'three') continue;
    const split = meter.loads.filter((l) => l.channels.some((id) => parseChannel(id).group === n) && l.group !== n);
    if (split.length) {
      issues.push({
        level: 'error',
        group: letter,
        loads: split.map((l) => l.key),
        message: `Group ${letter} is in three-phase mode, so the meter sends one value for the whole group and ` +
          `${split.map((l) => l.key).join(', ')} can't be measured on its own. Set group ${letter} to single-phase ` +
          `(write settings or ToolBox), or change its layout.`
      });
    }
    const whole = meter.loads.find((l) => l.group === n && l.channels.length === 2);
    if (whole && split.length) {
      issues.push({
        level: 'warning',
        group: letter,
        loads: [whole.key],
        message: `${whole.key} uses the group ${letter} value, which includes channel ${letter}3.`
      });
    }
  }
  for (const [letter, list] of Object.entries(ranges || {})) {
    // Rogowski coils: the meter sets 4000 A on the whole group, so an unused channel 3 still shows a range.
    const rogowski = list.every((r) => r === 5);
    list.forEach((range, c) => {
      const id = letter + (c + 1);
      const key = used.get(id);
      if (key && !range) {
        issues.push({ level: 'error', group: letter, loads: [key], message: `${id} is part of ${key}, but the meter has no CT range set for it, so it always reads 0.` });
      } else if (!key && range && !rogowski) {
        issues.push({ level: 'info', group: letter, loads: [], message: `${id} has a CT range set but no load key, so its readings are not released.` });
      }
    });
  }
  return issues;
}

// Compares the wiring readback (0x66) with the service setting.
function compareWiring(meter, reported) {
  if (!reported) return null;
  const configured = SERVICES[meter.service].wiring === 1 ? 'three-wire' : 'four-wire';
  return { match: configured === reported, configured, reported };
}

// Everything output 2 of cth01-processor reports for a settings reply.
function describeReadback(meter, readback) {
  const parsed = parseReadback(readback);
  const modes = {};
  const ranges = {};
  for (const [letter, g] of Object.entries(parsed.groups)) {
    modes[letter] = g.mode;
    ranges[letter] = g.channels.map((c) => c.range);
  }
  const issues = layoutIssues(meter, modes, ranges);
  const wiring = compareWiring(meter, parsed.wiring);
  if (wiring && !wiring.match) {
    issues.push({ level: 'warning', group: null, loads: [], message: `The meter reports ${wiring.reported} wiring; the ${SERVICES[meter.service].label} service expects ${wiring.configured}.` });
  }
  return { groups: parsed.groups, wiring, issues };
}

module.exports = { groupModes, parseReadback, layoutIssues, compareWiring, describeReadback };
