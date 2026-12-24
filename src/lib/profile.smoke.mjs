import assert from "node:assert/strict";
import "dotenv/config";
process.env.ENCRYPTION_KEY ||= "0000000000000000000000000000000000000000000000000000000000000000";
const { encrypt, isValidTurkishNationalId } = await import("../config/crypto.js");
const { missingPurchaseProfileFields, profileChangeBeforeValues, profileForResponse, profileUniqueConflictCode } = await import("./profile.js");

const complete = {
  name: "Ayşe",
  surname: "Yılmaz",
  phone: "+90 555 111 22 33",
  address: "Örnek Mahallesi No: 1",
  city: "İstanbul",
  country: "Türkiye",
  zip: "34000",
  social_security_number: "10000000146",
};

assert.equal(isValidTurkishNationalId("10000000146"), true);
assert.equal(isValidTurkishNationalId("11111111111"), false);
assert.equal(isValidTurkishNationalId("01234567890"), false);
assert.equal(profileUniqueConflictCode("users_national_id_hash_key"), "NATIONAL_ID_TAKEN");
assert.equal(profileUniqueConflictCode("users_phone_hash_key"), "PHONE_TAKEN");
assert.deepEqual(
  profileChangeBeforeValues(
    { phone: "+90 555 999 99 99", birthdate: "1991-02-03" },
    { phone: "+90 555 111 22 33", birthdate: new Date("1990-01-02T00:00:00Z") },
    { phone: "+90 555 999 99 99", birthdate: "1991-02-03" },
  ),
  { phone: "+90 555 111 22 33", birthdate: "1990-01-02" },
);
assert.deepEqual(missingPurchaseProfileFields(complete), []);
assert.deepEqual(missingPurchaseProfileFields({ ...complete, address: " " }), ["address"]);
assert.deepEqual(missingPurchaseProfileFields({ ...complete, phone: "123" }), ["phone"]);
assert.deepEqual(
  missingPurchaseProfileFields({ ...complete, social_security_number: "123" }),
  [],
);
assert.deepEqual(
  missingPurchaseProfileFields({ ...complete, social_security_number: "11111111111" }),
  [],
);

// Yabancı (Paddle) sipariş: yalnız ad, soyad, ülke ve doğrulanmış e-posta.
const foreignBase = { name: "Jane", surname: "Doe", country: "US", email_verified: true };
for (const country of ["US", "SG", "IN"]) {
  assert.deepEqual(missingPurchaseProfileFields({ ...foreignBase, country }), []);
  assert.deepEqual(missingPurchaseProfileFields({ ...foreignBase, country }, { currency: "EUR" }), []);
}
assert.deepEqual(missingPurchaseProfileFields({ ...foreignBase, email_verified: false }), ["emailVerified"]);
assert.deepEqual(missingPurchaseProfileFields({ ...foreignBase, surname: " " }), ["surname"]);
// Yabancı ülke ama TRY (iyzico) yolu: katı kural.
assert.equal(missingPurchaseProfileFields({ ...foreignBase }, { currency: "TRY" }).includes("address"), true);
// TR: eksik adres/telefon reddedilir; USD seçilse de ülke TR ise katı.
assert.deepEqual(missingPurchaseProfileFields({ ...complete, address: "" }, { currency: "USD" }), ["address"]);
assert.deepEqual(missingPurchaseProfileFields({ ...complete, phone: "" }), ["phone"]);
assert.deepEqual(
  missingPurchaseProfileFields({ name: "Ali", surname: "Veli", country: "TR", email_verified: true }, { currency: "USD" }),
  ["phone", "address", "city", "zip"],
);
// Ülke bilinmiyor: kayıt ülkesi yabancı + USD ise yalnız ülke eksik; kayıt ülkesi de yoksa katı.
assert.deepEqual(
  missingPurchaseProfileFields({ name: "Jane", surname: "Doe", email_verified: true, signup_country_code: "US" }),
  ["country"],
);
assert.deepEqual(
  missingPurchaseProfileFields({ name: "Jane", surname: "Doe", email_verified: true, signup_country_code: "TR" }),
  ["phone", "address", "city", "country", "zip"],
);
assert.deepEqual(
  missingPurchaseProfileFields({ name: "Jane", surname: "Doe", email_verified: true }),
  ["phone", "address", "city", "country", "zip"],
);

const encryptedIdentity = encrypt("10000000146", "users.social_security_number");
const baseUser = {
  id: "user-1",
  email: "safe@example.com",
  phone: null,
  address: null,
  birthdate: null,
  gender: null,
  social_security_number: encryptedIdentity,
};
const normalResponse = profileForResponse(baseUser);
assert.equal(normalResponse.social_security_number, null);
assert.equal(normalResponse.has_identity_record, true);
assert.equal(normalResponse.phone, null);
assert.equal(normalResponse.address, null);
assert.equal(normalResponse.birthdate, null);
assert.equal(normalResponse.gender, null);
assert.equal(normalResponse.has_phone, false);
assert.equal(normalResponse.has_address, false);
assert.equal(normalResponse.has_birthdate, false);
assert.equal(normalResponse.has_gender, false);
assert.equal(
  profileForResponse(baseUser, { includeSensitiveIdentity: true }).social_security_number,
  "10000000146",
);

const encryptedContact = {
  ...baseUser,
  phone: encrypt("+90 555 111 22 33", "users.phone"),
  address: encrypt("Örnek Mahallesi No: 1", "users.address"),
  birthdate: "1990-01-02",
  gender: "OTHER",
};
const contactResponse = profileForResponse(encryptedContact);
assert.equal(contactResponse.phone, null);
assert.equal(contactResponse.address, null);
assert.equal(contactResponse.birthdate, null);
assert.equal(contactResponse.gender, null);
assert.equal(contactResponse.has_phone, true);
assert.equal(contactResponse.has_address, true);
assert.equal(contactResponse.has_birthdate, true);
assert.equal(contactResponse.has_gender, true);
assert.equal(profileForResponse(encryptedContact, { includeSensitiveFields: true }).phone, "+90 555 111 22 33");
assert.equal(profileForResponse(encryptedContact, { includeSensitiveFields: true }).address, "Örnek Mahallesi No: 1");
assert.equal(profileForResponse(encryptedContact, { includeSensitiveFields: true }).birthdate, "1990-01-02");
assert.equal(profileForResponse(encryptedContact, { includeSensitiveFields: true }).gender, "OTHER");
assert.equal(profileForResponse(encryptedContact, { includeSensitiveFields: true }).social_security_number, null);
const billingResponse = profileForResponse(encryptedContact, {
  includeSensitiveFields: true,
  includeSensitiveIdentity: true,
});
assert.equal(billingResponse.social_security_number, "10000000146");

console.log("✓ sipariş öncesi zorunlu profil alanları doğrulandı");
// TC/kimlik no sipariş için isteğe bağlı: hiç girilmemiş olsa da profil eksik sayılmaz
assert.deepEqual(missingPurchaseProfileFields({ ...complete, social_security_number: null }), []);
