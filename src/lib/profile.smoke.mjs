import assert from "node:assert/strict";
import "dotenv/config";

const complete = {
  name: "Ayşe",
  surname: "Yılmaz",
  phone: "+90 555 111 22 33",
  address: "Örnek Mahallesi No: 1",
  city: "İstanbul",
  country: "Türkiye",
  zip: "34000",
};

assert.deepEqual(missingPurchaseProfileFields(complete), []);
assert.deepEqual(missingPurchaseProfileFields({ ...complete, address: " " }), ["address"]);
assert.deepEqual(missingPurchaseProfileFields({ ...complete, phone: "123" }), ["phone"]);
assert.deepEqual(
  missingPurchaseProfileFields({ ...complete, social_security_number: "123" }),
);

console.log("✓ sipariş öncesi zorunlu profil alanları doğrulandı");
