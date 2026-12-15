# @cpautomation/node-red-milesight-cth01

Node-RED nodes for the **Milesight CTH01** LoRaWAN multi-circuit power monitor on **ChirpStack v4**.

The CTH01 measures up to 12 current channels in four groups (A–D) against three voltage inputs. These
nodes let you describe which loads a meter measures, then turn each decoded uplink into **one standalone
single-meter message per load**, so the loads can flow into the same storage,
dashboards and alerts as any other energy meter.

- `cth01-meter` (config): the loads: which channels make up each load, their keys, and virtual loads.
- `cth01-loads`: buffers split uplinks, follows each group's mode, and releases each load once its
  reading is complete.
- `cth01-read-settings`: asks the meter to report its settings (discovery).
- `cth01-write-settings` (optional): writes CT sizes, directions and modes to the meter by downlink,
  if you manage them from Node-RED instead of Milesight ToolBox.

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
                                                                         ├─ output 2: meter settings and modes
                                                                         └─ output 3: incomplete
[inject] → [cth01-write-settings] ─┐
[inject] → [cth01-read-settings] ──┴→ [mqtt out]
```

Import the example from **Menu → Import → Examples → @cpautomation/node-red-milesight-cth01**.

## Describing a meter

The meter config describes **loads**, not how the meter is set up. CT sizes, directions and each group's
single-phase or three-phase mode live in the meter itself (set with ToolBox, or with
`cth01-write-settings`). `cth01-loads` reads each group's mode from the uplinks and adapts.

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
3. **Loads**: for each group A–D, pick the layout, then give each load a key (and optionally a label).

   | Layout | Loads | Meter mode it works with |
   |---|---|---|
   | single-phase × 3 | each channel with a key is its own load | single-phase only |
   | split-phase (1+2) | channels 1+2 are one load (L1 + L2); channel 3 can be a separate load | either |
   | three-phase (1+2+3) | channels 1–3 are one load | either |

   - Each channel's voltage reference is fixed by its position: channel 1 of every group uses L1 (V1),
     channel 2 uses L2 (V2), channel 3 uses L3 (V3). A single-phase load on channel 3 only reads
     correctly if V3 is wired.
   - The key becomes the device name of the released meter, so keep it stable.
4. **Virtual loads**: a signed sum of keys, e.g. `+ main - sub_1 - sub_2`, or `+ feeder_1 + feeder_2`
   for parallel conductors. Virtual loads may reference other virtual loads.
5. **Application ID** (advanced) is only used for downlinks. When blank, the ChirpStack application ID
   from the meter's latest uplink is used.

### Single-phase and three-phase mode

The meter reports each group in one of two modes, set per group in the meter:

- **single-phase mode**: a value per channel for power, energy and power factor.
- **three-phase mode**: one value for the whole group (smaller uplinks, so a reading is less likely to be
  split); current is still per channel.

Split-phase and three-phase loads use the channel values when they are there and the group value
otherwise, so they work in either mode. Single-channel loads need single-phase mode: if their group is in
three-phase mode, `cth01-loads` shows it in its status and on output 2, and those loads are not released.
In three-phase mode the group value includes channel 3, so a split-phase load's total does too.

### Example: 120/240 V split-phase site

| Group | Sensors (in the meter) | Layout | Channels | Key |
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

## Reading and writing settings

`cth01-read-settings` asks the meter for its CT settings, wiring mode and firmware version (each is its
own `0xEF` query; there is no single "read everything" command). The reply arrives on output 2 of
`cth01-loads` as `cth01/settings`: each group's mode, sensor, and per channel the CT range and direction,
plus `issues` such as a single-channel load in a three-phase group, or a channel in a load with no CT
range set. Output 2 also sends `cth01/modes` whenever a group is first seen in, or changes, mode.

`cth01-write-settings` holds the CT settings to write: per group the sensor, the mode, and per channel
the range and direction. **Copy from meter** fills them in from the last settings reply; **Modes from
loads** picks three-phase mode for three-phase loads and single-phase mode for the rest. It sends one
downlink per ticked group (commands `0x67`–`0x6a`, fPort 85) and, by default, a settings read 10 s later.

- Range is set per channel, so CT sizes can be mixed in a group: 100, 300, 500 or 1000 A.
  **Rogowski coils** (4000 A) must be used on every channel of their group, and the meter applies
  4000 A to the whole group.
- Firmware v1.1 has been seen to ignore range code 5 (4000 A Rogowski) over LoRaWAN while accepting
  other codes. If the readback still shows the old range, set that group with **Milesight ToolBox**
  over Bluetooth.
- Changing a group's range resets its energy totals on the meter.

### Upgrading from 0.2.x

Older meter configs held CT sizes and a "meter totals" option. Loads keep working without changes. The
CT settings are kept with the meter config and used by `cth01-write-settings` until you open that node
and save it, which moves them onto it.

## Developing

```
npm install
npm run dev
```

starts Node-RED on http://127.0.0.1:1899 with this package linked in, from a git-ignored `.dev/` folder,
and restarts it when a file in `lib/` or `nodes/` changes (reload the editor to see editor changes).
The dev flow replays the uplinks in `test/fixtures/`, and any ChirpStack uplink JSON you drop into
`.dev/captures/` (one uplink or an array). Downlinks go to a debug node, not to a broker.
`npm run dev -- --reset` restores the dev flow; `npm test` runs the tests.

## Licence

MIT. Milesight and CTH01 are trademarks of Xiamen Milesight IoT Co., Ltd. This package is not affiliated
with or endorsed by Milesight.
