/** Sabit metinler: devir yanıtı (model metni değil, deterministik) ve ürün bilgisi. */
export const LANGS = ["tr", "en", "de", "fr", "zh"];

export const FORWARDED_REPLY = {
  tr: "Merhaba,\n\nBen DeployVera AI Asistanıyım. Talebinizi teknik ekibimize ilettim, ekibimizden biri en kısa sürede size dönecek.",
  en: "Hello,\n\nI am the DeployVera AI Assistant. I have passed your request to our technical team, and someone from the team will get back to you as soon as possible.",
  de: "Hallo,\n\nich bin der DeployVera KI-Assistent. Ich habe Ihre Anfrage an unser technisches Team weitergeleitet; jemand aus dem Team meldet sich so schnell wie möglich bei Ihnen.",
  fr: "Bonjour,\n\nJe suis l'assistant IA de DeployVera. J'ai transmis votre demande à notre équipe technique ; un membre de l'équipe vous répondra dès que possible.",
  zh: "你好，\n\n我是 DeployVera AI 助手。我已将你的请求转交给我们的技术团队，同事会尽快回复你。",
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
