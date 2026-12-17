# @cpautomation/node-red-milesight-cth01

Node-RED nodes for the **Milesight CTH01** LoRaWAN multi-circuit power monitor on **ChirpStack v4**.

The CTH01 measures up to 12 current channels in four groups (A–D) against three voltage inputs. These
nodes let you describe which loads each meter measures, then turn each decoded uplink into **one standalone
single-meter message per load**, so the loads can flow into the same storage,
dashboards and alerts as any other energy meter. They can also change every meter setting and send commands
by downlink.

1. `cth01-meter` (config): the loads of one meter: which channels make up each load, their keys, and
   virtual loads. Add one per meter.
2. `cth01 processor`: one node handles every meter. It buffers split uplinks, follows
   each group's mode, and releases each load once its reading is complete. It also passes on settings
   snapshots and acknowledgements.
3. `cth01 settings`: every CTH01 setting, in tabs. Writes the ticked sections, or reads everything.
4. `cth01 command`: report now, reboot, rejoin, sync time, history retrieval, and clear history / energy.
5. `cth01-write-settings` and `cth01-read-settings`: the 0.3 nodes. Still work, superseded by
   `cth01 settings`.

> **Configure on site with Milesight ToolBox.** Settings can be changed by downlink, but over LoRaWAN the
> meter misses some downlinks and replies, and some settings (for example 4000 A Rogowski ranges on firmware
> v1.1) are not accepted at all. Milesight ToolBox, over Bluetooth or NFC, gives more reliable results and is
> almost always needed as part of installation: CT sizes and sensor types, wiring, reporting and LoRaWAN
> settings. Use the downlink settings and commands here for minor remote changes whose result you can verify
> in the read-back.

## Install

From the Node-RED palette manager, search for `milesight-cth01`, or:

```
npm install @cpautomation/node-red-milesight-cth01
```

Requires Node-RED 3.0 or later and Node.js 18 or later.

Provided as-is on a best-effort basis, with no official product support or SLA. Report problems in
[GitHub issues](https://github.com/albertgoodwin/node-red-milesight-cth01/issues).

## Before you start

- Decode uplinks in ChirpStack with **Milesight's official CTH01 codec** (device profile codec), from
  [Milesight-IoT/SensorDecoders › cth-series/cth01](https://github.com/Milesight-IoT/SensorDecoders/tree/main/cth-series/cth01)
  (`cth01-decoder.js`; not the `cth01-compress` variant). This package reads the decoder's output; it
  does not decode bytes and does not include the codec.
- Subscribe to ChirpStack's MQTT integration: `application/+/device/+/event/up`, as JSON.
- To send settings or commands, publish to `application/{applicationId}/device/{devEui}/command/down` on the same
  broker. The MQTT user needs permission to publish there.

## Flow

```
[mqtt in: application/+/device/+/event/up] → [cth01 processor] → your database insert
                                                  ├─ output 2: meter settings, modes and acks
                                                  └─ output 3: incomplete
[cth01 settings] ─┐
[cth01 command]  ─┴→ [mqtt out]
```

No switch is needed in front of the processor: it ignores uplinks from devices that are not one of its
meters. Import the example from **Menu → Import → Examples → @cpautomation/node-red-milesight-cth01**.

## The cth01 processor

Under **Meters**, choose **All configured meters** (the default) or **Selected meters**. With one
processor and many `cth01-meter` config nodes, each uplink is matched to its meter by DevEUI. Use
**Selected meters** to split meters across processors, for example with different required quantities.

The dialog lists every meter with a pencil to edit it, and an **add meter** button. A meter added there is
ticked when the processor uses selected meters. Meters can also be edited from the **Configuration nodes**
sidebar.

Older flows used one processor per meter; the `meter` property they hold is still honoured.

## Describing a meter

The meter config describes **loads**, not how the meter is set up. CT sizes, directions and each group's
single-phase or three-phase mode live in the meter itself (set with ToolBox, or with
`cth01 settings`). The processor reads each group's mode from the uplinks and adapts.

In the `cth01-meter` config node:

1. **Seen** lists CTH01 devices that reached a `cth01 processor` since Node-RED started. Pick one to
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
three-phase mode, the processor shows it in its status and on output 2, and those loads are not released.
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

When many report items are switched on, the CTH01 spreads one reading over several uplinks. the processor
keeps the latest value of each channel field and releases a load as soon as every **required** quantity
(by default active power and forward energy) has arrived for all of its channels. Virtual loads follow
once their members are released. Anything still missing when the **window** (default 60 s) runs out is
reported on output 3.

Stored records, which the meter sends after a coverage gap, carry their own timestamps and are released
separately, so they never mix with live values.

## Settings and commands

### cth01 settings

Use this for minor remote changes you can verify in the read-back. Set the meter up on site with Milesight
ToolBox (see the note at the top).

Holds every CTH01 setting, one tab per area. Each tab has an **include this section when writing** tick;
only ticked sections are sent. On input it encodes them and sends downlinks on fPort 85 (set the same
way for every downlink node; fPort and confirmed are options on the node).

| Tab | What | Commands |
|---|---|---|
| Interfaces | CT groups A–D (sensor, mode, range and direction per channel) and the wiring mode | `0x67`–`0x6a`, `0x66` |
| Reporting | report interval and which items the meter reports | `0x61`, `0x6c` |
| Storage | storage, retransmission, retransmission and retrieval intervals | `0xc5` (sub-commands 0–3) |
| Time | timezone, daylight saving, monthly time sync | `0xc7`, `0xc6`, `0x6d` |
| Calibration | temperature calibration | `0x6b` |
| Alarms | temperature, current ×12, voltage ×3, THDi ×12, THDv ×3, unbalance, global alarm | `0x76`–`0x7c` |
| Device | Bluetooth name | `0x64` |

1. **Write.** The default action. A message with nothing ticked is an error. `msg.settings` can override
   part of the configured settings (objects merge by key, arrays by element). On the Reporting tab the
   interval and the items are written separately: `{ "reporting": { "include": true, "sendItems": false, "interval": 5 } }`
   changes only the interval. The items are one setting on the meter, so every unticked item is switched off
   when they are written.
2. **Read all.** Set `msg.action = 'read'`. Sends one `0xEF` query per setting, packed into downlinks. The
   replies come back through the processor's output 2. The CTH01 has no read-all downlink (`0xEE` is only
   an uplink flag the meter sends after a reset). Firmware v1.1 does not report its reporting interval, daylight saving, two of the four storage settings or the
   Bluetooth name, so those tabs keep what is set in the node.
   The meter drops some downlinks, so queries that get no answer are re-sent **retry delay** after the last downlink (default
   30 s), up to **retries** times (default 3). The status shows how many were answered. This relies on a
   `cth01 processor` receiving that meter's uplinks in the same Node-RED.
3. **Copy from meter.** Fills the tabs from the last settings snapshot the processor received, so you start
   from what the meter holds instead of defaults.
4. **Packing and spacing.** Downlinks leave 10 s apart (**gap**), because the meter misses a downlink that
   arrives while it is sending a reply. Commands are packed into as few downlinks as fit in **max bytes** (default 8, about two queries). On a real meter, bigger downlinks were answered less often, likely because the reply did not fit one uplink. A command is
   never split.
5. **Follow-up read.** After a write, the node reads all settings again after a delay (default 10 s) so the
   readback shows what the meter accepted. It can be turned off.
6. **Changes only.** On by default. A write compares each setting with what the meter last reported and
   sends only the ones that differ, so changing one alarm sends one command instead of 33. A setting is
   compared only if the meter answered for it within **trust** hours (default 24); otherwise it is sent.
   Settings firmware v1.1 never reports (reporting interval, daylight saving, two storage settings,
   Bluetooth name) are always sent when their section is included. A written setting is not trusted again
   until the meter answers for it. Changes made with ToolBox are not seen until the next read.
   `msg.force = true` writes everything. The status shows how many unchanged settings were skipped.

Each downlink carries `msg.cth01` with the action, the items it holds and the hex bytes.

**Acknowledgements.** The meter answers writes with `0xEF` result codes. The processor sends them on
output 2 with topic `cth01/ack`: `success`, or one of `error order`, `error password`, `error read params`,
`error write params`, `error read`, `error write`, `error read apply`, `error write apply`. A failed ack shows
red in the processor's status.

- Range is set per channel, so CT sizes can be mixed in a group: 100, 300, 500 or 1000 A.
  **Rogowski coils** (4000 A) must be used on every channel of their group, and the meter applies
  4000 A to the whole group.
- Firmware v1.1 has been seen to ignore range code 5 (4000 A Rogowski) over LoRaWAN while accepting
  other codes. If the readback still shows the old range, set that group with **Milesight ToolBox**
  over Bluetooth. The node warns when it sends range 5.
- **Changing a group's CT range resets that group's energy totals on the meter.** Save a copy of the totals
  first.

### cth01 command

Sends one command per message. Choose it on the node, or set `msg.command`; `msg.args` carries arguments.

| Command | Does | Destructive |
|---|---|---|
| `report` | send a report now (`0xB9`) | no |
| `reboot` | reboot the meter (`0xBE`) | no |
| `rejoin` | rejoin the network (`0xB6`) | no |
| `sync-time` | ask the network server for the time (`0xB8`) | no |
| `history-point` | retrieve stored history near `time` (`0x5B`) | no |
| `history-range` | retrieve stored history from `start` to `end` (`0x5C`) | no |
| `stop-history` | stop a history retrieval (`0x5D`) | no |
| `clear-history` | delete stored history (`0x5E`) | **yes** |
| `clear-energy` | clear total energy, all channels or one `channel` 1–12 (`0x5F`) | **yes** |

Times are unix seconds, a Date, or a date string. History commands take a `type` 0–3.

**Destructive commands** are refused unless **allow destructive** is ticked on the node **and** the message
has `msg.confirm === true`. Both are needed, so a stray message cannot wipe data.

### Where settings live

1. **In the meter.** That is the only copy that matters.
2. **In the flow.** The settings node holds what Node-RED would write. It may differ from the meter until
   you write, or use **Copy from meter**.
3. **In Node-RED's global context** (`cth01_meters`). The processor keeps what each meter last reported, when
   each setting was last confirmed, and the devices it has seen. With a file-backed context store
   (`contextStorage: { default: { module: "localfilesystem" } }` in settings.js) it survives restarts; with the
   default memory store it is lost on restart. Send a read (`msg.action = 'read'`) to refresh it.

## Upgrading to 0.5.0

1. **The processor's type is now `cth01-processor`** (it was `cth01-loads`). This package is pre-1.0, so
   there is no alias: after upgrading, existing processor nodes show as unknown. Add a `cth01 processor`
   in their place with the same settings, or replace `"type": "cth01-loads"` with
   `"type": "cth01-processor"` in an exported flow and import it again.
2. **Settings writes send only what changed** by default (see **Changes only**). Tick it off, or send
   `msg.force = true`, to write everything.
3. **What the meters reported is kept in global context** (`cth01_meters`) and survives restarts with a
   file-backed context store.

## Upgrading from 0.3.x

1. The processor now handles all meters by default. A processor from 0.3 that names one meter keeps that
   meter, so flows behave as before. Open the node and choose **All configured meters** to use one
   processor for everything.
2. `cth01-write-settings` and `cth01-read-settings` still work, but are superseded by `cth01 settings`
   (write, and read all) and `cth01 command`. Their CT settings can be copied into a `cth01 settings` node.
3. The processor's output 2 now also carries settings snapshots and `0xEF` acks (topic `cth01/ack`).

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

MIT, provided as-is without warranty: see [LICENSE](LICENSE). Milesight and CTH01 are trademarks of Xiamen Milesight IoT Co., Ltd. This package is not affiliated
with or endorsed by Milesight.
