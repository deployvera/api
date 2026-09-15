import assert from "node:assert/strict";

const {
  adminServiceOrderTemplate,
  complimentaryExpiryTemplate,
  deploymentFailureTemplate,
  loginAlertTemplate,
} = await import("./mailer.js");

  user: {
    email: "new-user@example.com",
    name: "Ada <script>",
    surname: "Lovelace",
  },
  registeredAt: "2026-09-09T12:00:00.000Z",
});

assert.match(registration.text, /new-user@example\.com/);
assert.match(registration.html, /Ada &lt;script&gt; Lovelace/);
assert.doesNotMatch(registration.html, /Ada <script>/);

const order = adminServiceOrderTemplate({
  user: { email: "customer@example.com" },
  invoice: {
    number: "DV-2026-0003",
    total: 118.8,
    currency: "TRY",
    paid: false,
  },
  planName: "Docker Başlangıç",
});

assert.match(order.text, /customer@example\.com/);
assert.match(order.text, /DV-2026-0003/);
assert.match(order.text, /118,80 ₺/);
assert.match(order.text, /Ödeme bekliyor/);

const login = loginAlertTemplate({
  name: "Ada <script>",
  signedInAt: "2026-09-10T08:34:56.000Z",
  ip: "203.0.113.4",
  userAgent: "Example Browser <unsafe>",
  lang: "en",
  securityUrl: "https://deployvera.com/clientarea/settings",
});
assert.equal(login.subject, "New sign-in to your account");
assert.match(login.text, /203\.0\.113\.4/);
assert.match(login.html, /Ada &lt;script&gt;/);
assert.match(login.html, /Example Browser &lt;unsafe&gt;/);
assert.doesNotMatch(login.html, /Example Browser <unsafe>/);

const buildFailure = deploymentFailureTemplate({
  deployment: { id: "deployment-1", name: "site <unsafe>" },
  panelUrl: "https://deployvera.com/clientarea/deployments/deployment-1",
  theme: "dark",
});
assert.match(buildFailure.text, /clientarea\/deployments\/deployment-1/);
assert.match(buildFailure.html, /site &lt;unsafe&gt;/);
assert.doesNotMatch(buildFailure.html, /site <unsafe>/);

const complimentary = complimentaryExpiryTemplate({
  service: { id: "service-1", label: "Blog <unsafe>" },
  daysRemaining: 3,
  panelUrl: "https://deployvera.com/clientarea/services/service-1",
});
assert.equal(complimentary.subject, "Ücretsiz hizmetinizin süresi doluyor");
assert.match(complimentary.text, /3 gün sonra/);
assert.match(complimentary.html, /Blog &lt;unsafe&gt;/);
assert.doesNotMatch(complimentary.html, /Blog <unsafe>/);

  panelUrl: "https://deployvera.com/clientarea/services/service-1",
});

console.log("mailer notification smoke: ok");
