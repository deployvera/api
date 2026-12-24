import assert from "node:assert/strict";
import { isPracticalEmailAddress, normalizeEmailAddress } from "./email-address.js";

assert.equal(normalizeEmailAddress("  User+pilot@Example.COM "), "user+pilot@example.com");
assert.equal(isPracticalEmailAddress("user+pilot@example.com"), true);
assert.equal(isPracticalEmailAddress("first.last@sub.example.com"), true);
assert.equal(isPracticalEmailAddress('"j.o.h.n.d.o.e"@gmail.com'), false);
assert.equal(isPracticalEmailAddress("j..doe@example.com"), false);
assert.equal(isPracticalEmailAddress("j.doe@example"), false);
assert.equal(isPracticalEmailAddress("j.doe@-example.com"), false);

console.log("✓ kayıt e-postaları normalize ediliyor; teslimatta sorun çıkaran quoted/bozuk adresler reddediliyor");
