// Bir hizmeti (bütün uygulama + DB'leriyle) başka Coolify sunucusuna taşıma planı. Saf fonksiyon:
// hiçbir şeyi değiştirmez. Birim hizmettir, uygulama değil: özel ağ (dvsvc_<hizmet>) ve cgroup
// havuzu sunucuya özgüdür, hizmetin kaynakları ayrı sunucularda birbirine ulaşamaz.
// Akış: docs/ops/MULTI_SERVER.md "Taşıma".
import { isLikelyApex } from "./custom-domains.js";

export function planServiceMove({ service, deployments = [], databases = [], sourceServerUuid, targetServerUuid }) {
  if (!service?.id) throw new TypeError("service gerekli");
  if (!targetServerUuid) throw new TypeError("hedef sunucu gerekli");
  if (sourceServerUuid === targetServerUuid) return { steps: [], blockers: ["Hizmet zaten hedef sunucuda"] };

  const blockers = deployments
    .filter((d) => d.build_pack === "dockercompose")
    .map((d) => `${d.id}: Compose dağıtımı için aday kopyalama yok; elle taşınmalı`);
  const steps = [`Hizmet ${service.id}: değişiklik kilidi al, otomatik dağıtımı ve faturalama işlemlerini beklet`];
  for (const db of databases) {
    steps.push(`DB ${db.id} (${db.engine}, ${db.coolify_uuid ?? "uuid yok"}): hedefte aynı kimlikle oluştur, yazmayı durdur, dump → restore, satır sayısı karşılaştır`);
  }
  for (const d of deployments) {
    steps.push(`Uygulama ${d.id} (${d.coolify_app_uuid}): hedefte aday oluştur (aynı ayar + env), kalıcı volume varsa rsync, derle, sağlık kontrolü`);
  }
  if (databases.length) steps.push("DB adresleri dv-<yeni uuid> olur: uygulama env değişkenlerini yeni takma adlara çevir, yeniden başlat");
  for (const d of deployments.filter((item) => item.exposure !== "PRIVATE")) {
    steps.push(`DNS: ${d.name}.<taban> için hedef sunucu IP'sine açık A kaydı (jokerin önüne geçer)`);
    if (d.custom_domain && isLikelyApex(d.custom_domain)) {
      steps.push(`${d.custom_domain} kök alan (A kaydı eski IP'de): kaynak Traefik'e hedefe aktaran SNI passthrough rotası ekle`);
    }
  }
  steps.push(
    `services.coolify_server_uuid = ${targetServerUuid}`,
    "Eski kaynakları 24 saat durdurulmuş tut; hata yoksa sil",
  );
  return { steps, blockers };
}
