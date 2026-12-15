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
   fill in the DevEUI and ChirpStack application ID.
2. **CT groups**: for each group, the sensor, range code and type. For each channel, the leg it
   measures (`L1`, `L2`, `L3` or `unused`) and its direction.

   | Range code | 0 | 1 | 2 | 3 | 4 | 5 |
   |---|---|---|---|---|---|---|
   | Sensor | none | 100 A | 300 A | 500 A | 1000 A | 4000 A Rogowski |

3. **Voltage inputs**: the leg each of V1–V3 is wired to.
4. **Loads**: a key, a label, a role and the channels, e.g. `A1, A2`. The key becomes the device name of
   the released meter, so keep it stable.
5. **Virtual loads**: a signed sum of other loads, e.g. `+ site_main - site_sub1 - site_sub2`.
   Virtual loads may reference other virtual loads.

### Example: 120/240 V split-phase site

| Group | Sensor | Channels | Load |
|---|---|---|---|
| A | 4000 A Rogowski | A1 = L1, A2 = L2 | `site_main` |
| B | 300 A CT | B1 = L1, B2 = L2 | `site_sub1` |
| C | 300 A CT | C1 = L1, C2 = L2 | `site_sub2` |
| D | 100 A CT | D1 = L1, D2 = L2 | `site_load_d` (inside zone 3) |
| | | | `site_zone3` = `+ site_main - site_sub1 - site_sub2` |

## Released messages

Each load comes out of output 1 as its own message, shaped like a ChirpStack uplink:

```json
{
  "time": "2026-12-11T21:42:04.734Z",
  "deviceInfo": {
    "tenantName": "Example Tenant",
    "applicationName": "energy_meters",
    "deviceProfileName": "Milesight CTH01 load",
    "deviceName": "site_main",
    "devEui": "24e1240000000001",
    "tags": { "parent_meter": "Example CTH01", "load_label": "Main", "load_role": "main", "load_virtual": "false" }
  },
  "object": {
    "act_power_a": 2.655, "act_power_b": 1.094, "act_power_total": 3.749,
    "pf_a": 1, "pf_b": 0.97,
    "act_energy_a": 0, "act_energy_b": 0.112, "act_energy_total": 0.112
  }
}
```

Legs map to suffixes `L1 → _a`, `L2 → _b`, `L3 → _c`. Channels on the same leg are summed. Keys:

| Key | Meaning |
|---|---|
| `act_power_*` | active power |
| `aprt_power_*` | apparent power |
| `kvar_*` | reactive power |
| `current_*` | current |
| `volts_ln_*` | voltage of the input on that leg |
| `pf_*` | power factor (kW / kVA when both are reported, otherwise the channel's own value) |
| `act_energy_*`, `act_ret_energy_*` | forward and reverse active energy (running totals) |
| `kvarh_fwd_*`, `kvarh_rev_*`, `kvah_*` | reactive and apparent energy |
| `thdi_*`, `thdv_*` | harmonic distortion (single-channel legs only) |

Values are passed on as the decoder scales them. The message also carries `tenant_name`,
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
