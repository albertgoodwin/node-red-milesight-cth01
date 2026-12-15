'use strict';

const { toWideObject } = require('./loads');

function topicPart(s) {
  return String(s).toLowerCase().trim().replace(/\s+/g, '_').replace(/[+#]/g, '');
}

// Builds one standalone "single meter" message for a released load.
// msg.payload is shaped like a ChirpStack v4 uplink event, with flat meter keys in `object`.
// Routing values are also set as msg properties so a downstream insert can use them directly.
function buildMessage(meter, entry, uplink) {
  const info = (uplink && uplink.deviceInfo) || {};
  const tenantName = meter.tenantName || info.tenantName || '';
  const applicationName = meter.applicationName || 'energy_meters';
  const load = entry.load;

  const tags = {
    parent_meter: meter.name || info.deviceName || meter.devEui,
    load_label: load.label,
    load_virtual: entry.virtual ? 'true' : 'false'
  };
  if (meter.location) tags.device_location = meter.location;

  const payload = {
    time: new Date(entry.ts).toISOString(),
    deviceInfo: {
      tenantName,
      applicationId: info.applicationId || meter.applicationId || undefined,
      applicationName,
      deviceProfileName: 'Milesight CTH01 load',
      deviceName: load.key,
      devEui: meter.devEui,
      tags
    },
    object: toWideObject(entry.reading)
  };

  const msg = {
    topic: [tenantName, applicationName, load.key].map(topicPart).join('/'),
    payload,
    tenant_name: tenantName,
    application_name: applicationName,
    device_name: load.key,
    direction: 'ingress',
    source: 'LoRa',
    cth01: { meter: meter.name, load: load.key, virtual: entry.virtual }
  };
  Object.assign(msg, tags);
  return msg;
}

module.exports = { buildMessage, topicPart };
