/**
 */
]);

export function requiresFullSuspension(code) {
}

const PLAIN_RULES = {
  OPEN_PROXY_TUNNEL: "a proxy or VPN tunnel service",
  PROXY_TUNNEL_WORKLOAD: "a proxy or tunnel workload",
  GAMBLING_CASINO_WORKLOAD: "an online gambling or casino workload",
};

/** Sahibe gösterilen düz dilli kural adı (İngilizce; panel 5 dilde kendi metnini ruleCode'dan üretebilir). */
export function plainRuleName(code) {
  return PLAIN_RULES[String(code || "")] || "content that our acceptable-use policy does not allow";
}
