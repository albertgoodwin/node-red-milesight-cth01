# @cpautomation/node-red-milesight-cth01

Node-RED nodes for the **Milesight CTH01** LoRaWAN multi-circuit power monitor on **ChirpStack v4**.

The CTH01 measures up to 12 current channels in four groups (A–D) against three voltage inputs. These
nodes let you describe how a meter is wired and which loads it measures, then turn each decoded uplink
into **one standalone single-meter message per load**, so the loads can flow into the same storage,
dashboards and alerts as any other energy meter.

- `cth01-meter` (config): CT groups, the leg each channel measures, loads and virtual loads.
- `cth01-loads`: buffers split uplinks and releases each load once its reading is complete.
- `cth01-write-settings`: writes the CT group settings to the meter by downlink.
- `cth01-read-settings`: asks the meter to report its settings.

## Install

From the Node-RED palette manager, search for `milesight-cth01`, or:

```
npm install @cpautomation/node-red-milesight-cth01
```

Requires Node-RED 3.0 or later and Node.js 18 or later.

## Before you start

- Decode uplinks in ChirpStack with **Milesight's official CTH01 codec** (device profile codec). This
  package reads the decoder's output; it does not decode bytes and does not include the codec.
- Subscribe to ChirpStack's MQTT integration: `application/+/device/+/event/up`, as JSON.
- To send settings, publish to `application/{applicationId}/device/{devEui}/command/down` on the same
  broker. The MQTT user needs permission to publish there.

## Flow

```
[mqtt in: application/+/device/+/event/up] → [switch: is CTH01?] → [cth01-loads] → your database insert
                                                                         ├─ output 2: settings readback
                                                                         └─ output 3: incomplete
[inject] → [cth01-write-settings] ─┐
[inject] → [cth01-read-settings] ──┴→ [mqtt out]
```

Import the example from **Menu → Import → Examples → @cpautomation/node-red-milesight-cth01**.

## Describing a meter

In the `cth01-meter` config node:

1. **Seen** lists CTH01 devices that reached a `cth01-loads` node since Node-RED started. Pick one to
   fill in the DevEUI.
2. **Service**: the site's electrical service.

   | Service | Wiring (0x66) | Line-to-line voltage | New groups start as |
   |---|---|---|---|
   | 120/240 V split-phase | 4-wire | V1 + V2 | split-phase |
   | 120/208 V (two legs of a wye) | 4-wire | √(Va² + Vb² + Va·Vb) | split-phase |
   | Three-phase wye (4-wire) | 4-wire | √(Va² + Vb² + Va·Vb) per pair | three-phase |
   | Three-phase delta (3-wire) | 3-wire | not calculated | three-phase only |
   | Single-phase (2-wire) | 4-wire | not calculated | single-phase × 3 |

   Real power and energy don't depend on the service: with a neutral, a load's total is the sum of its
   leg-to-neutral readings whether the legs are 120° or 180° apart. Only a delta (no neutral) needs the
   meter's three-wire mode. Milesight's documents disagree on what command 0x66 is called (four-wire /
   three-wire vs single-phase / three-phase), so read it back after writing it.
3. **CT groups and loads**: for each group A–D, pick the sensor and the layout, then for each channel
   its range and direction, and a key where the layout needs one.

   | Layout | Loads | Meter setting |
   |---|---|---|
   | single-phase × 3 | each used channel is its own load, with its own key | single-phase |
   | split-phase (1+2) | channels 1+2 are one load (L1 + L2); channel 3 can be a separate load | single-phase |
   | split-phase (1+2), meter totals | the meter adds channels 1+2 itself; channel 3 must be unused | three-phase |
   | three-phase (1+2+3) | channels 1–3 are one load | three-phase |

   - Each channel's voltage reference is fixed by its position: channel 1 of every group uses L1 (V1),
     channel 2 uses L2 (V2), channel 3 uses L3 (V3). A single-phase load on channel 3 only reads
     correctly if V3 is wired.
   - Range is set per channel, so CT sizes can be mixed in a group: 100, 300, 500 or 1000 A.
     **Rogowski coils** (4000 A) must be used on every channel of their group, and the meter applies
     4000 A to the whole group. Unused channels are written with range 0 and ignored.
   - The key becomes the device name of the released meter, so keep it stable.
   - **Meter totals** makes uplinks smaller (one value per group instead of three), so a reading is
     less likely to be split over several uplinks. You lose per-leg power, energy and power factor;
     per-leg current is still reported. Test it on your meter before relying on it.
4. **Virtual loads**: a signed sum of keys, e.g. `+ main - sub_1 - sub_2`, or `+ feeder_1 + feeder_2`
   for parallel conductors. Virtual loads may reference other virtual loads.
5. **Application ID** (advanced) is only used for downlinks. When blank, the ChirpStack application ID
   from the meter's latest uplink is used.

### Example: 120/240 V split-phase site

| Group | Sensor | Layout | Channels | Key |
|---|---|---|---|---|
| A | 4000 A Rogowski | split-phase | A1 (L1) + A2 (L2) | `main` |
| B | 300 A CTs | split-phase | B1 (L1) + B2 (L2) | `sub_1` |
| C | 300 A CTs | split-phase | C1 (L1) + C2 (L2) | `sub_2` |
| D | 100 A CTs | split-phase | D1 (L1) + D2 (L2) | `load_d` (inside zone 3) |
| | | virtual | | `zone_3` = `+ main - sub_1 - sub_2` |

## Released messages

Each load comes out of output 1 as its own message, shaped like a ChirpStack uplink:

```json
{
  "time": "2026-12-11T21:42:04.734Z",
  "deviceInfo": {
    "tenantName": "Example Tenant",
    "applicationName": "energy_meters",
    "deviceProfileName": "Milesight CTH01 load",
    "deviceName": "main",
    "devEui": "24e1240000000001",
    "tags": { "parent_meter": "Example CTH01", "load_label": "Main", "load_virtual": "false" }
  },
  "object": {
    "act_power_a": 2.655, "act_power_b": 1.094, "act_power_total": 3.749,
    "pf_a": 1, "pf_b": 0.97,
    "act_energy_a": 0, "act_energy_b": 0.112, "act_energy_total": 0.112
  }
}
```

Legs map to suffixes `L1 → _a`, `L2 → _b`, `L3 → _c`, and `_total` sums the legs. A three-phase group
reports power, energy and power factor only as group values, so its load carries `*_total` (including
`pf_total`) and per-leg current. When voltage reporting is on, `volts_ll_*` is calculated from the
service. Keys:

| Key | Meaning |
|---|---|
| `act_power_*` | active power |
| `aprt_power_*` | apparent power |
| `kvar_*` | reactive power |
| `current_*` | current |
| `volts_ln_*` | voltage of the input on that leg |
| `volts_ll_ab`, `_bc`, `_ca`, `_avg` | line-to-line voltage, calculated from the service |
| `pf_*` | power factor (kW / kVA when both are reported, otherwise the channel's own value) |
| `act_energy_*`, `act_ret_energy_*` | forward and reverse active energy (running totals) |
| `kvarh_fwd_*`, `kvarh_rev_*`, `kvah_*` | reactive and apparent energy |
| `thdi_*`, `thdv_*` | harmonic distortion (single-channel legs only) |

Units: kW, kvar, kVA, kWh, kvarh, kVAh, A, V. The meter reports W and Wh; Milesight's decoder divides
by 1000. The message also carries `tenant_name`,
`application_name`, `device_name`, `topic`, `source` and `direction` as message properties, so a
database insert can use them directly.

## Buffering

When many report items are switched on, the CTH01 spreads one reading over several uplinks. `cth01-loads`
keeps the latest value of each channel field and releases a load as soon as every **required** quantity
(by default active power and forward energy) has arrived for all of its channels. Virtual loads follow
once their members are released. Anything still missing when the **window** (default 60 s) runs out is
reported on output 3.

Stored records, which the meter sends after a coverage gap, carry their own timestamps and are released
separately, so they never mix with live values.

## Writing and reading settings

`cth01-write-settings` sends one downlink per selected group (commands `0x67`–`0x6a`, fPort 85) and, by
default, a settings read 10 s later. The meter's reply arrives on output 2 of `cth01-loads`, compared with
the config node.

Known behaviour: firmware v1.1 has been seen to ignore range code 5 (4000 A Rogowski) over LoRaWAN while
accepting other codes. If the readback still shows the old range, set that group with **Milesight
ToolBox** over Bluetooth, then read settings again.

Changing a group's range resets its energy totals on the meter.

## Licence

MIT. Milesight and CTH01 are trademarks of Xiamen Milesight IoT Co., Ltd. This package is not affiliated
with or endorsed by Milesight.
