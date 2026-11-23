/**
 * Kademeli askı (fail closed): YALNIZ aşağıdaki üç kod güvenilir hesapta proje durdurma ile sınırlanabilir.
 * Diğer her kod (bilinmeyen/yeni, ABUSE_ ve RUNTIME_ önekli, biçimi bozuk, PHISHING, MINING vb.) tam hesap askısıdır.
 */
export const SOFT_ELIGIBLE_CODES = new Set([
  "OPEN_PROXY_TUNNEL",
  "PROXY_TUNNEL_WORKLOAD",
  "GAMBLING_CASINO_WORKLOAD",
]);

export function requiresFullSuspension(code) {
  return !SOFT_ELIGIBLE_CODES.has(String(code ?? ""));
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
