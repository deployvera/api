/** Sabit metinler: devir yanıtı (model metni değil, deterministik) ve ürün bilgisi. */
export const LANGS = ["tr", "en", "de", "fr", "zh"];

export const FORWARDED_REPLY = {
  fr: "Bonjour,\n\nJe suis l'assistant IA de DeployVera. J'ai transmis votre demande à notre équipe technique ; un membre de l'équipe vous répondra dès que possible.",
};

export const normalizeLang = (value, fallback = "tr") => {
  const code = String(value ?? "").trim().toLowerCase().slice(0, 2);
  return LANGS.includes(code) ? code : fallback;
};

// Yalnız kamuya açık, panel/dokümandaki gerçeklerden. Fiyat yok: fiyatlar canlı katalogdan gelir.
export const PRODUCT_FACTS = `DeployVera: sabit aylık fiyatlı uygulama barındırma. GitHub veya GitLab deposu bağlanır, "yayınla" denir, ilerleme panelden izlenir.
- Docker konteynerleri; boşta uykuya geçmez, fatura trafikle artmaz.
- Dockerfile veya desteklenen otomatik derleme (Railpack/Nixpacks gibi) ile derlenir.
- Uygulamalar için ortam değişkenleri, özel alan adı (HTTPS), yönetilen PostgreSQL, MySQL, MongoDB ve Redis ve MCP ile ajan dağıtımı vardır.
- Ücretli paketlerde ilk kurulum müşteriyle birlikte yapılır.
- SLA, serverless/edge fonksiyon ve global CDN sunulmaz.
- Paket kotaları ve fiyatlar canlı katalogdadır; sen RAKAM VERME, "güncel paketler ve fiyatlar deployvera.com'da" de.
- Dokümantasyon: https://deployvera.com/docs (tek izinli bağlantı).`;
