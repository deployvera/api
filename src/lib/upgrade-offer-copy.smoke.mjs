import assert from "node:assert/strict";

const offer = { active: true, code: "TM40HZD7AM", percent: 50 };
const starter = { memoryMb: 2048, cpu: 1, apps: 3 };
const panel = "https://deployvera.com";
assert.deepEqual([...OFFER_LANGS].sort(), ["de", "en", "fr", "tr", "zh"]);

let rendered = 0;
for (const lang of OFFER_LANGS) {
  for (const firstName of ["Ayşe", ""]) {
    for (const project of ["my-shop", ""]) {
      for (const wall of ["apps", "resources", "none"]) {
        for (const recentBuilds of [12, 2, null]) {
          const copy = upgradeOfferCopy({ lang, firstName, project, recentBuilds, wall, starter, offer, monthlyPrice: 7, panel });
          const text = upgradeOfferText(copy);
          const all = `${copy.subject}\n${text}`;
          assert.doesNotMatch(all, /undefined|null|NaN|\[object/, `${lang}/${firstName}/${project}/${wall}/${recentBuilds}`);
          assert.ok(text.includes("discount=TM40HZD7AM"), "bağlantı indirim kodunu taşır");
          assert.ok(text.includes("TM40HZD7AM"), "kod metinde görünür");
          assert.ok(text.includes("→"), "fiyat satırı (eski → yeni)");
          assert.ok(text.includes("3.50") || text.includes("3,50") || text.includes("3.5"), `indirimli fiyat ${lang}`);
          assert.ok(text.includes("10"), "ilk 10 sınırı");
          assert.doesNotMatch(copy.subject, /50|%|off|indirim|Rabatt|réduction|折扣/i, "konu satırında indirim/% yok");
          assert.equal(copy.subject.includes("my-shop"), project !== "", "konuda proje adı yalnız varsa");
          assert.equal(text.includes(firstName || "\u0000"), Boolean(firstName), "ad varsa selamlamada");
          assert.ok(text.includes("Alex"), "kurucu imzası");
          // build cümlesi yalnız >= 5 build iken
          assert.equal(text.includes("12"), recentBuilds === 12, `build sayısı ${lang}`);
          rendered += 1;
        }
      }
    }
  }
}
assert.equal(rendered, 5 * 2 * 2 * 3 * 3);

// Duvar cümleleri: apps -> "one-app limit", resources -> memory and CPU, none -> hiçbiri (EN)
const en = (wall, project = "my-shop") => upgradeOfferText(upgradeOfferCopy({ lang: "en", firstName: "Sam", project, recentBuilds: 9, wall, starter, offer, monthlyPrice: 7, panel }));
assert.match(en("apps"), /one-app limit/);
assert.match(en("resources"), /my-shop is pushing against the free plan's memory and CPU limits/);
assert.match(en("resources", ""), /your app is pushing against/);
assert.doesNotMatch(en("none"), /also noticed/);
assert.match(en("none"), /my-shop has been deployed 9 times in the last 30 days/);
assert.match(en("none", ""), /you deployed 9 times/);
assert.match(en("none"), /\$7\.00 → \$3\.50 a month/);
assert.equal(upgradeOfferCopy({ lang: "en", firstName: "Sam", project: "x", wall: "none", starter, offer, monthlyPrice: 7, panel }).subject, "x on DeployVera: a thank-you from Alex");
assert.equal(upgradeOfferCopy({ lang: "en", offer, panel }).subject, "A thank-you from Alex at DeployVera");
assert.equal(upgradeOfferCopy({ lang: "tr", project: "x", offer, panel }).subject, "x için DeployVera'dan küçük bir teşekkür");
assert.equal(upgradeOfferCopy({ lang: "tr", offer, panel }).subject, "DeployVera'dan küçük bir teşekkür");

// Plan sayısı yoksa (okunamadı) sayı UYDURULMAZ; fiyat yoksa fiyat satırı yazılmaz ama metin bozulmaz.
const bare = upgradeOfferText(upgradeOfferCopy({ lang: "en", firstName: "Sam", offer, starter: null, monthlyPrice: null, panel }));
assert.doesNotMatch(bare, /GB RAM|\d+ apps|undefined|null/);
assert.match(bare, /your own domain and automatic deploys on every git push/);
// Bilinmeyen dil -> en; proje adındaki işaretler temizlenir
assert.doesNotMatch(upgradeOfferCopy({ lang: "xx", project: "<b>a</b>", offer, panel }).subject, /[<>]/);
