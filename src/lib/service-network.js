import { workspaceBrokerConfigured } from './workspace-capability.js';
// The host reconciler attaches these aliases only to the canonical service network.
// Provider UUIDs survive container replacements; display names and IPs do not.
export function internalEndpoint(uuid, port, kind = 'APPLICATION') {
  const number = Number(port);
  if (kind !== 'APPLICATION' || !/^[a-z0-9_-]{6,100}$/i.test(String(uuid || '')) ||
      !Number.isInteger(number) || number < 1 || number > 65535) return null;
  return { host: `dv-${uuid}`, port: number, address: `dv-${uuid}:${number}`, scope: 'SERVICE' };
}

export function deploymentNetworkMetadata(row) {
  return { ...row, internal_endpoint: internalEndpoint(row.coolify_app_uuid, row.port,
    row.coolify_resource_kind || 'APPLICATION'), workspace_broker_configured: workspaceBrokerConfigured() };
}

export function applicationAccessSettings(domains, exposure = 'PUBLIC') {
  if (!['PUBLIC', 'PRIVATE'].includes(exposure)) throw new Error('EXPOSURE_INVALID');
  return exposure === 'PRIVATE'
    ? { domains: '', ports_mappings: '', is_preview_deployments_enabled: false }
    : { domains: domains.filter(Boolean).join(',') };
}
