import assert from "node:assert/strict";

const {
  adminServiceOrderTemplate,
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

console.log("mailer notification smoke: ok");
