'use strict';

// Flattens the object produced by Milesight's official CTH01 decoder into channel fields:
//   g<group>.ch<channel>.<quantity>   e.g. g1.ch2.kw
//   g<group>.tot.<quantity>           group total (group reports one value, mask bit 0)
//   v<input>.<quantity>               voltage inputs
//   dev.<quantity>                    device-level values
//
// The decoder numbers groups per item pair: <item>1.group1/2 are groups A/B, <item>2.group1/2 are C/D.

const PAIR_ITEMS = {
  active_power: 'kw',
  reactive_power: 'kvar',
  apparent_power: 'kva',
  forward_active_energy: 'kwh_fwd',
  reverse_active_energy: 'kwh_rev',
  forward_reactive_energy: 'kvarh_fwd',
  reverse_reactive_energy: 'kvarh_rev',
  apparent_energy: 'kvah'
};

const READBACK_KEY = /^(current_interface[1-4]|voltage_interface|version|report_enable|ans|reporting_interval|collection_interval|tsl_version|product_sn|product_name|product_pn|temperature_unit|time_zone|daylight_saving_time|month_statistics_settings|temperature_calibration_settings|bluetooth_name|data_storage_settings|temperature_alarm_settings|current_alarm_settings|voltage_alarm_settings|thdi_alarm_settings|thdv_alarm_settings|voltage_unbalance_alarm_settings|alarm_global_settings|device_status|oem_id|product_frequency_band|lorawan_configuration_settings)$/;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function addChannels(fields, group, obj, qty) {
  if (!obj || typeof obj !== 'object') return;
  for (let c = 1; c <= 3; c++) {
    const v = num(obj['chan' + c]);
    if (v !== null) fields[`g${group}.ch${c}.${qty}`] = v;
  }
}

function flattenRecord(rec) {
  const fields = {};
  if (!rec || typeof rec !== 'object') return fields;

  for (const [item, qty] of Object.entries(PAIR_ITEMS)) {
    for (const pair of [1, 2]) {
      const o = rec[item + pair];
      if (!o || typeof o !== 'object') continue;
      for (const g of [1, 2]) {
        const group = (pair - 1) * 2 + g;
        addChannels(fields, group, o['group' + g], qty);
        const total = num(o['group' + g + '_value']);
        if (total !== null) fields[`g${group}.tot.${qty}`] = total;
      }
    }
  }

  const pf = rec.power_factor;
  if (pf && typeof pf === 'object') {
    for (let g = 1; g <= 4; g++) {
      addChannels(fields, g, pf['group' + g], 'pf');
      const total = num(pf['group' + g + '_value']);
      if (total !== null) fields[`g${g}.tot.pf`] = total;
    }
  }

  for (const [item, qty] of [['current', 'a'], ['thdi', 'thdi']]) {
    if (!Array.isArray(rec[item])) continue;
    rec[item].forEach((entry, i) => {
      const v = num(entry && typeof entry === 'object' ? entry.value : entry);
      if (v !== null && i < 12) fields[`g${Math.floor(i / 3) + 1}.ch${(i % 3) + 1}.${qty}`] = v;
    });
  }

  for (const [item, qty] of [['voltage', 'v'], ['thdv', 'thdv']]) {
    if (!Array.isArray(rec[item])) continue;
    rec[item].forEach((entry, i) => {
      const v = num(entry && typeof entry === 'object' ? entry.value : entry);
      if (v !== null && i < 3) fields[`v${i + 1}.${qty}`] = v;
    });
  }

  const temp = num(rec.temperature);
  if (temp !== null) fields['dev.temp_c'] = temp;
  // (sic) the decoder spells it "imbalcance"
  const unbal = num(rec.voltage_three_phase_imbalcance);
  if (unbal !== null) fields['dev.vunbal'] = unbal;

  return fields;
}

function flatten(object) {
  const out = { fields: {}, readback: {}, history: [] };
  if (!object || typeof object !== 'object') return out;

  out.fields = flattenRecord(object);

  for (const key of Object.keys(object)) {
    if (READBACK_KEY.test(key)) out.readback[key] = object[key];
  }

  if (Array.isArray(object.history)) {
    out.history = object.history.map((rec) => ({
      ts: typeof rec.timestamp === 'number' ? rec.timestamp * 1000 : null,
      fields: flattenRecord(rec)
    }));
  }

  return out;
}

module.exports = { flatten, flattenRecord, PAIR_ITEMS };
