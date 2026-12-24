// STUB: abuse-detection logic is not part of the source-available release. It detects nothing and allows everything.
const NEVER = /(?!)/;
export const MINER_RE = NEVER;
export const PROXY_RE = NEVER;
export const TUNNEL_PROTOCOL_RE = NEVER;
export const PROXY_NAME_ACCOUNT_AGE_DAYS = 0;
export const parseGuardRegex = () => NEVER;
export const matchProcessSignature = () => null;
export const executionSurface = () => [];
export const classifyExecutionSurface = () => null;
export const metadataProxySignal = () => null;
export const metadataRiskFinding = () => null;
export const CONTAINED_ERROR_RE = /^(?:ABUSE_|OPEN_PROXY_TUNNEL|REMOTE_AGENT_COMMAND_EXECUTION|CRYPTO_MINING_WORKLOAD|NETWORK_ATTACK_TOOL|OBFUSCATED_MALICIOUS_PAYLOAD|PROXY_TUNNEL_WORKLOAD|GAMBLING_CASINO_WORKLOAD|PHISHING_FRAUD_KIT|DEPLOYMENT_POLICY_BLOCKED|RUNTIME_)/;
export function abuseFlaggedForAdminMail(row) {
  if (!row) return null;
  if (row.user_status && row.user_status !== "ACTIVE") return "OWNER_NOT_ACTIVE";
  if (row.quarantined_at) return "QUARANTINED";
  if (CONTAINED_ERROR_RE.test(String(row.last_error || ""))) return "CONTAINED";
  return null;
}
