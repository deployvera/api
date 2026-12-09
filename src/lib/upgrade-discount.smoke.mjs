import assert from "node:assert/strict";
import { upgradeDiscountConfig, resolveUpgradeDiscountCode, upgradeOfferPublic, upgradeOfferForMail } from "./upgrade-discount.js";
const { freemiumUpsellTemplate } = await import("./mailer.js");

const now = new Date("2026-11-25T12:00:00Z");
const def = upgradeDiscountConfig({}, now);
assert.equal(def.active, true);
assert.equal(def.code, "TM40HZD7AM");
assert.equal(def.percent, 50);
assert.equal(def.endsAt, null, "varsayılan bitiş tarihi yok");

// kapatma / bitiş
assert.equal(upgradeDiscountConfig({ UPGRADE_DISCOUNT_ACTIVE: "false" }, now).active, false);
assert.equal(upgradeDiscountConfig({ UPGRADE_DISCOUNT_ENDS: "2026-11-01T00:00:00+03:00" }, now).active, false);
assert.equal(upgradeDiscountConfig({ UPGRADE_DISCOUNT_ENDS: "2026-12-06T23:59:59+03:00" }, now).active, true);
assert.equal(upgradeDiscountConfig({ UPGRADE_DISCOUNT_ENDS: "bozuk" }, now).active, false);
assert.equal(upgradeOfferPublic({ UPGRADE_DISCOUNT_ACTIVE: "false" }, now).code, undefined);

// K1: açık (kimlik doğrulamasız) görünüm indirim kodunu ASLA içermez; yalnız 4 alan döner
for (const env of [{}, { UPGRADE_DISCOUNT_CODE: "NEW10" }, { UPGRADE_DISCOUNT_ENDS: "2026-12-06T23:59:59+03:00" }, { UPGRADE_DISCOUNT_ACTIVE: "false" }]) {
  const pub = upgradeOfferPublic(env, now);
  assert.deepEqual(Object.keys(pub).sort(), ["active", "endsAt", "percent", "scope"]);
  assert.equal("code" in pub, false, "açık config code içermemeli");
  const json = JSON.stringify(pub);
  assert.doesNotMatch(json, /TM40HZD7AM|NEW10/, "kod değeri hiçbir alanda geçmemeli");
}
assert.equal(upgradeOfferPublic({}, now).active, true);
assert.equal(upgradeOfferPublic({ UPGRADE_DISCOUNT_ACTIVE: "false" }, now).active, false);
// e-posta yolu (sunucu içi) kodu taşımaya devam eder; resolve yolu değişmedi
assert.equal(upgradeOfferForMail({}, now).code, "TM40HZD7AM");
assert.equal(upgradeOfferForMail({ UPGRADE_DISCOUNT_ACTIVE: "false" }, now).code, null);

// kod çözümleme: yalnızca yapılandırılmış kod; yönetici test kuponu ve rastgele kodlar reddedilir
assert.equal(resolveUpgradeDiscountCode("tm40hzd7am", {}, now), "TM40HZD7AM");
assert.equal(resolveUpgradeDiscountCode("DVADMCDB1D66C6CB5", {}, now), null);
assert.equal(resolveUpgradeDiscountCode("DEPLOY50", {}, now), null);
assert.equal(resolveUpgradeDiscountCode("x; DROP", {}, now), null);
assert.equal(resolveUpgradeDiscountCode("TM40HZD7AM", { UPGRADE_DISCOUNT_ACTIVE: "false" }, now), null);
assert.equal(resolveUpgradeDiscountCode(null, {}, now), null);
assert.equal(resolveUpgradeDiscountCode("NEW10", { UPGRADE_DISCOUNT_CODE: "NEW10" }, now), "NEW10");

// şablonlar: 5 dil x 3 aşama
const BANNED = /ilk\s*10|first\s*10|erste[nr]?\s*10|10 premiers|前\s*10|kalan|remaining|verbleibend|restant|剩余|last chance|letzte chance|dernière chance|最后机会|only \d+|nur noch|plus que|countdown|geri sayım|garanti|guarantee|refund|iade|erstattung|rembours|退款|hurry|acele|dépêch|beeil/i;
const on = { active: true, code: "TM40HZD7AM", percent: 50, endsAt: null };
const off = { active: false, code: null, percent: 50, endsAt: null };
const prices = { tr: 190, en: 7, de: 6.5, fr: 6.5, zh: 7 };
for (const lang of ["tr", "en", "de", "fr", "zh"]) {
  for (const stage of ["day7_custom_domain", "day21_growth", "limit_pressure"]) {
    for (const limit of ["resource", "domain"]) {
      const withOffer = freemiumUpsellTemplate({ name: "Ada", lang, stage, limit, project: "Benim <App>", offer: on, monthlyPrice: prices[lang] });
      for (const body of [withOffer.text, withOffer.html]) {
        assert.match(body, /\/clientarea\/order\?category=container&(?:amp;)?plan=container-basic/);
        assert.match(body, /discount=TM40HZD7AM/);
        assert.match(body, /currency=(TRY|USD|EUR)/);
        assert.doesNotMatch(body, /container-starter|DEPLOY50|2026-12-06/);
      }
      assert.doesNotMatch(withOffer.html, /Benim <App>/, "proje adı kaçışlanmalı");
      assert.match(withOffer.text, /Benim/);
      assert.match(withOffer.text, /Alex/);
      assert.doesNotMatch(withOffer.subject + withOffer.text, BANNED, `${lang}/${stage}`);
      assert.ok(withOffer.text.split(/\s+/).length <= 140, `${lang}/${stage} kısa olmalı`);
      assert.equal((withOffer.text.match(/https?:\/\//g) || []).length, 1, "tek bağlantı");

      const noOffer = freemiumUpsellTemplate({ name: "Ada", lang, stage, limit, offer: off, monthlyPrice: prices[lang] });
      assert.doesNotMatch(noOffer.text + noOffer.html, /discount=|50\s?%|%\s?50|50 ?%/, `${lang}/${stage}: indirim yok`);
      assert.match(noOffer.text, /plan=container-basic/);
    }
  }
}

// bitiş tarihi verildiyse metinde görünür, bitince cümle kalkar
const ends = upgradeOfferPublic({ UPGRADE_DISCOUNT_ENDS: "2026-12-06T23:59:59+03:00" }, now);
assert.match(freemiumUpsellTemplate({ name: "Ada", lang: "tr", offer: ends }).text, /Aralık 2026/);
const expired = upgradeOfferPublic({ UPGRADE_DISCOUNT_ENDS: "2026-12-06T23:59:59+03:00" }, new Date("2026-12-07T00:00:00+03:00"));
assert.doesNotMatch(freemiumUpsellTemplate({ name: "Ada", lang: "tr", offer: expired }).text, /discount=|%50/);
console.log("upgrade discount + upsell copy: ok");
