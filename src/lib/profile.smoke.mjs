import assert from "node:assert/strict";
import "dotenv/config";
process.env.ENCRYPTION_KEY ||= "0000000000000000000000000000000000000000000000000000000000000000";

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

const baseUser = {
  id: "user-1",
  email: "safe@example.com",
  phone: null,
  address: null,
  social_security_number: encryptedIdentity,
};
const normalResponse = profileForResponse(baseUser);
assert.equal(normalResponse.social_security_number, null);
assert.equal(normalResponse.has_identity_record, true);
assert.equal(
  profileForResponse(baseUser, { includeSensitiveIdentity: true }).social_security_number,
);

console.log("✓ sipariş öncesi zorunlu profil alanları doğrulandı");
