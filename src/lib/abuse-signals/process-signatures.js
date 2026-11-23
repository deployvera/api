export const CONTAINED_ERROR_RE = /^(?:ABUSE_|OPEN_PROXY_TUNNEL|REMOTE_AGENT_COMMAND_EXECUTION|CRYPTO_MINING_WORKLOAD|NETWORK_ATTACK_TOOL|OBFUSCATED_MALICIOUS_PAYLOAD|PROXY_TUNNEL_WORKLOAD|GAMBLING_CASINO_WORKLOAD|PHISHING_FRAUD_KIT|DEPLOYMENT_POLICY_BLOCKED|RUNTIME_)/;
export function abuseFlaggedForAdminMail(row) {
  if (!row) return null;
  if (row.user_status && row.user_status !== "ACTIVE") return "OWNER_NOT_ACTIVE";
  if (row.quarantined_at) return "QUARANTINED";
  if (CONTAINED_ERROR_RE.test(String(row.last_error || ""))) return "CONTAINED";
  return null;
}
