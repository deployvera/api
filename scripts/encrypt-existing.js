/**
 * Şifreleme öncesi yazılmış satırları şifreli biçime taşır.
 *
 * Bir kez çalıştırılır; şifreli satırlara ("v1:" önekli) dokunmaz, yani
 * tekrar çalıştırmak zararsızdır. Değerleri ekrana basmaz.
 *
 * Tablo sahibiyle bağlanmalı — hosting_app rolü RLS yüzünden başkasının
 * satırını göremez.
 *
 *   node scripts/encrypt-existing.js
 */
import dotenv from "dotenv";
import postgres from "postgres";
import { encrypt, phoneIndex, nationalIdIndex } from "../src/config/crypto.js";

dotenv.config();

const sql = postgres({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_OWNER_USER || process.env.DB_USER,
  password: process.env.DB_OWNER_PASSWORD || process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

const isEncrypted = (value) => typeof value === "string" && value.startsWith("v1:");

const rows = await sql`
  SELECT id, phone, address, social_security_number
  FROM users
  ORDER BY id
`;

let touched = 0;

for (const row of rows) {
  const needsPhone = row.phone && !isEncrypted(row.phone);
  const needsAddress = row.address && !isEncrypted(row.address);
  const needsNationalId =
    row.social_security_number && !isEncrypted(row.social_security_number);

  if (!needsPhone && !needsAddress && !needsNationalId) continue;

  await sql`
    UPDATE users SET
      phone = ${needsPhone ? encrypt(row.phone, "users.phone") : row.phone},
      phone_hash = ${needsPhone ? phoneIndex(row.phone) : sql`phone_hash`},
      address = ${needsAddress ? encrypt(row.address, "users.address") : row.address},
      social_security_number = ${
        needsNationalId
          ? encrypt(row.social_security_number, "users.social_security_number")
          : row.social_security_number
      },
      national_id_hash = ${
        needsNationalId ? nationalIdIndex(row.social_security_number) : sql`national_id_hash`
      }
    WHERE id = ${row.id}
  `;

  touched += 1;
}

console.log(`✓ ${touched}/${rows.length} satır şifrelendi`);
await sql.end();
