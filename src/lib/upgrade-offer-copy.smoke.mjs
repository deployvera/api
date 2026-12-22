import assert from "node:assert/strict";
import { upgradeOfferCopy, upgradeOfferFollowupCopy, followupSubject, upgradeOfferText, OFFER_LANGS, OFFER_SIGNATURE, offerSignatureText } from "./upgrade-offer-copy.js";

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
          assert.ok(text.includes("plan=container-basic"), "Studio planı");
          assert.ok(text.includes("→"), "fiyat satırı (eski → yeni)");
          assert.ok(text.includes("3.50") || text.includes("3,50") || text.includes("3.5"), `indirimli fiyat ${lang}`);
          assert.ok(text.includes("10"), "ilk 10 sınırı");
          assert.doesNotMatch(copy.subject, /50|%|off|indirim|Rabatt|réduction|折扣/i, "konu satırında indirim/% yok");
          assert.equal(copy.subject.includes("my-shop"), project !== "", "konuda proje adı yalnız varsa");
          assert.equal(text.includes(firstName || "\u0000"), Boolean(firstName), "ad varsa selamlamada");
          assert.ok(text.includes("Alex"), "kurucu imzası");
          assert.equal(copy.blocks.filter((b) => b.includes("discount=")).length, 1, "tek sipariş bağlantısı");
          assert.equal(text.split("discount=").length - 1, 1);
          assert.ok(text.trimEnd().endsWith(offerSignatureText()), `imza ${lang}`);
          assert.ok(text.includes("\n\nAlex\n\nAlex Founder\n"), "gövde kapanışı yalnız Alex, tam ad imzada");
          assert.equal(text.split("Alex Founder").length - 1, 1, "tam ad bir kez");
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
assert.match(en("apps"), /Studio removes that wall: 2 GB RAM, 1 CPU, 3 apps, your own domain, and automatic deploys on every git push\./);
assert.match(en("resources"), /my-shop is pushing against the free plan's memory and CPU limits/);
assert.match(en("resources", ""), /your app is pushing against/);
assert.doesNotMatch(en("none"), /also noticed/);
assert.match(en("none"), /Studio gives you 2 GB RAM/);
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
assert.equal(offerSignatureText(), "Alex Founder\nKurucu · Founder, DeployVera\nfounder@deployvera.com\ndeployvera.com\nUygulamanı Git’ten sabit fiyatla yayınla · Deploy from Git at a flat price.");
assert.equal(OFFER_SIGNATURE.accent, "#C6F35C");

// Mailer: düz kişisel HTML, markasız; gönderen kimliği; abonelik altbilgisi
const { upgradeOfferTemplate, upgradeOfferSender } = await import("./mailer.js");
for (const lang of OFFER_LANGS) {
  const mail = upgradeOfferTemplate({ name: "Ayşe Y", lang, project: "my-shop", recentBuilds: 12, wall: "apps", starter, monthlyPrice: 7, unsubscribeUrl: "https://deployvera.com/unsubscribe?e=a&t=b" });
  assert.doesNotMatch(mail.html, /<img|<h1|background:#06|nb-text|button/i, "marka şablonu/logo/düğme yok");
  assert.doesNotMatch(mail.html + mail.text, /undefined|null/);
  assert.ok(mail.text.includes(offerSignatureText()));
  assert.match(mail.html, /border-left:3px solid #C6F35C;padding:0 0 0 14px/);
  assert.match(mail.html, /<a href="mailto:founder@deployvera\.com"/);
  assert.match(mail.html, /<a href="https:\/\/deployvera\.com" style="color:#3b82f6/);
  assert.ok(mail.html.includes("Git’ten"), "gerçek kesme işareti");
  assert.match(mail.text, /unsubscribe\?e=a/, "düz metin abonelik satırı");
  assert.match(mail.html, /<a href="[^"]*\/clientarea\/order\?[^"]*discount=TM40HZD7AM"/);
  assert.equal((mail.html.match(/<a /g) || []).length, 4, "sipariş + e-posta + site + abonelik");
}
assert.deepEqual(upgradeOfferSender({}, "hello@deployvera.com"), { from: { name: "Alex Founder", address: "founder@deployvera.com" }, replyTo: "founder@deployvera.com", aligned: true });
assert.equal(upgradeOfferSender({ UPGRADE_OFFER_FROM_EMAIL: "Me@DeployVera.com" }, "hello@deployvera.com").from.address, "me@deployvera.com");
// Farklı alan adı SES kimliğiyle hizalı değil -> MAIL_FROM'a düşer; bozuk adres de aynı
assert.equal(upgradeOfferSender({ UPGRADE_OFFER_FROM_EMAIL: "alex@gmail.com" }, "hello@deployvera.com").from.address, "hello@deployvera.com");
assert.equal(upgradeOfferSender({ UPGRADE_OFFER_FROM_EMAIL: "bad address" }, "hello@deployvera.com").aligned, false);

// --- Ek posta (stage "followup") ---------------------------------------------------------------
const inactive = { active: false, code: null, percent: 50 };
let followups = 0;
for (const lang of OFFER_LANGS) {
  for (const firstName of ["Ayşe", ""]) {
    for (const project of ["my-shop", ""]) {
      for (const [variant, o] of [["offer", offer], ["used_up", inactive]]) {
        for (const initialSubject of ["", upgradeOfferCopy({ lang, project, offer, panel }).subject]) {
          const copy = upgradeOfferFollowupCopy({ lang, firstName, project, initialSubject, offer: o, panel });
          const text = upgradeOfferText(copy);
          const all = `${copy.subject}\n${text}`;
          const tag = `${lang}/${firstName}/${project}/${variant}`;
          assert.doesNotMatch(all, /undefined|null|NaN|\[object/, tag);
          assert.equal(copy.variant, variant);
          assert.match(copy.subject, /^Re: /, `Re: konu ${tag}`);
          assert.doesNotMatch(copy.subject, /^Re: Re: /i);
          assert.equal(copy.subject, `Re: ${upgradeOfferCopy({ lang, project, offer, panel }).subject}`, "ilk konuyla aynı (saklı ya da yeniden hesaplanan)");
          assert.equal(text.includes(firstName || "\u0000"), Boolean(firstName), "ad varsa selamlamada");
          assert.equal(text.includes("my-shop"), project !== "", "proje adı yalnız varsa");
          assert.ok(text.includes("\n\nAlex\n\nAlex Founder\n"), "aynı kapanış + imza");
          assert.ok(text.trimEnd().endsWith(offerSignatureText()), "aynı imza sabiti");
          if (variant === "offer") {
            assert.ok(text.includes("discount=TM40HZD7AM"), "bağlantı kodu taşır");
            assert.equal(text.split("discount=").length - 1, 1, "tek bağlantı");
            assert.ok(text.includes("10"), "ilk 10 sınırı");
            assert.equal(copy.url.startsWith(panel), true);
          } else {
            assert.doesNotMatch(text, /TM40HZD7AM|discount=|https?:\/\//, "kullanıldı sürümünde kod ve bağlantı yok");
            assert.equal(copy.url, "");
            assert.doesNotMatch(text, /10 (müşteri|customers|Kunden|clients|位)/, "ilk 10 vaadi yok");
          }
          followups += 1;
        }
      }
    }
  }
}
assert.equal(followups, 5 * 2 * 2 * 2 * 2);
// Saklı konu kullanılır; çift "Re:" olmaz; satır sonu temizlenir
assert.equal(followupSubject({ lang: "en", project: "x", initialSubject: "Custom subject\r\nBcc: a@b.c" }), "Re: Custom subject Bcc: a@b.c");
assert.equal(followupSubject({ lang: "en", initialSubject: "Re: Already" }), "Re: Already");
assert.equal(followupSubject({ lang: "tr", project: "x" }), "Re: x için DeployVera'dan küçük bir teşekkür");
assert.equal(followupSubject({ lang: "en" }), "Re: A thank-you from Alex at DeployVera");
const fuEn = upgradeOfferText(upgradeOfferFollowupCopy({ lang: "en", firstName: "Sam", project: "my-shop", offer, panel }));
assert.match(fuEn, /^Hi Sam,\n\nA quick follow-up to my note from a few days ago, in case it got buried\./);
assert.match(fuEn, /put my-shop on your own domain, and every git push deploys it automatically/);
assert.match(fuEn, /The code for 50% off for life is still open \(first 10 customers\):\nhttps:\/\/deployvera\.com\/clientarea\/order\?/);
assert.match(fuEn, /This is the last email you'll get from me about this offer\./);
const usedEn = upgradeOfferText(upgradeOfferFollowupCopy({ lang: "en", firstName: "Sam", project: "my-shop", offer: inactive, panel }));
assert.match(usedEn, /The launch discount has been claimed, but my other offer still stands/);
assert.match(usedEn, /reply and I'll set it up with you in 15 minutes\./);
assert.doesNotMatch(usedEn, /last email/);
// offer.active=true ama kod yok -> kullanıldı sürümü (bozuk bağlantı gitmez)
assert.equal(upgradeOfferFollowupCopy({ lang: "en", offer: { active: true, code: null, percent: 50 }, panel }).variant, "used_up");
// Mailer şablonu: Re: konu, HTML'de bağlantı yalnız etkin sürümde; kullanıldı sürümünde sipariş bağlantısı yok
const { upgradeOfferTemplate: tpl, threadMessageId } = await import("./mailer.js");
for (const lang of OFFER_LANGS) {
  const on = tpl({ name: "Ayşe Y", lang, project: "my-shop", offer, stage: "followup", initialSubject: "", unsubscribeUrl: "https://deployvera.com/unsubscribe?e=a&t=b" });
  const off = tpl({ name: "Ayşe Y", lang, project: "my-shop", offer: inactive, stage: "followup", initialSubject: "", unsubscribeUrl: "https://deployvera.com/unsubscribe?e=a&t=b" });
  for (const mail of [on, off]) {
    assert.match(mail.subject, /^Re: /);
    assert.doesNotMatch(mail.html + mail.text, /undefined|null|<img|<h1|button/i);
    assert.match(mail.text, /unsubscribe\?e=a/, "aynı abonelik altbilgisi");
    assert.match(mail.html, /<a href="https:\/\/deployvera\.com\/unsubscribe/);
    assert.ok(mail.text.includes(offerSignatureText()));
  }
  assert.equal((on.html.match(/<a /g) || []).length, 4);
  assert.equal((off.html.match(/<a /g) || []).length, 3, "kullanıldı: bağlantısız (e-posta + site + abonelik)");
  assert.doesNotMatch(off.html, /discount=/);
}
// Başlangıç (initial) şablonu aynı kalır
assert.match(tpl({ name: "A", lang: "en", project: "p", offer, unsubscribeUrl: "https://x.test/u" }).subject, /^p on DeployVera/);
// Message-ID doğrulaması: açılı parantez eklenir, CR/LF/boşluk/ikili parantez reddedilir
assert.equal(threadMessageId("<abc@email.amazonses.com>"), "<abc@email.amazonses.com>");
assert.equal(threadMessageId("abc@host"), "<abc@host>");
for (const bad of [null, undefined, "", "abc", "<a b@c>", "<a@b>\r\nBcc: x@y.z", "a@b\nc", "<<a@b>>", "x".repeat(300) + "@h"]) assert.equal(threadMessageId(bad), null, String(bad));
console.log("✓ upgrade-offer-copy: 5 dil x ad/proje/duvar/build yedekleri, konu satırı, tek bağlantı, kod, fiyat, ek posta (iki sürüm, Re: konu, Message-ID)");
