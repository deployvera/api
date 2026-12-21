import { withUser } from "./db-context.js";
import {
  decrypt,
  encrypt,
  isValidTurkishNationalId,
  nationalIdIndex,
  normalizeNationalId,
  normalizePhone,
  phoneIndex,
} from "../config/crypto.js";
import { isForeignPaddleOrder, isTurkeyCountry, normalizeIdentityDocument } from "./billing-region.js";
import { profileRequiredFieldCleared } from "./panel-parity.js";

export class ProfileError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const optional = (value, max) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > max) throw new ProfileError("PROFILE_INVALID");
  return text;
};

export const profileForResponse = (
  user,
  { includeSensitiveFields = false, includeSensitiveIdentity = false } = {},
) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  surname: user.surname,
  // Ordinary `/me` responses are used throughout the panel and can be made
  // with a short-lived access token alone. Keep reversible profile data
  // behind server-side billing reads; callers can still learn whether a
  // value exists and replace it without resending the old value.
  phone: includeSensitiveFields ? decrypt(user.phone, "users.phone") : null,
  has_phone: Boolean(user.phone),
  address: includeSensitiveFields ? decrypt(user.address, "users.address") : null,
  has_address: Boolean(user.address),
  city: user.city,
  country: user.country,
  zip: user.zip,
  role: user.role,
  status: user.status,
  birthdate: includeSensitiveFields ? user.birthdate : null,
  has_birthdate: Boolean(user.birthdate),
  gender: includeSensitiveFields ? user.gender : null,
  has_gender: Boolean(user.gender),
  // Kimlik belgesi normal profil yanıtında çözülmez. Böylece kısa ömürlü
  // access token ele geçirilse dahi TC kimlik/pasaport numarası okunamaz.
  social_security_number: includeSensitiveIdentity
    ? decrypt(user.social_security_number, "users.social_security_number")
    : null,
  has_identity_record: Boolean(user.social_security_number),
  signup_country_code: includeSensitiveFields ? user.signup_country_code ?? null : undefined,
  email_verified: user.email_verified,
  phone_verified: user.phone_verified,
  discount_percent: Number(user.discount_percent ?? 0),
  build_failure_notifications: user.build_failure_notifications,
  created_at: user.created_at,
});

export async function getProfile(userId, options = {}) {
  return withUser(userId, async (tx) => {
    const [user] = await tx`
      SELECT id, email, name, surname, phone, address, city, country, zip,
             role, status, birthdate, gender, social_security_number,
             email_verified, phone_verified, created_at, signup_country_code,
             build_failure_notifications, founder_discount_percent AS discount_percent
      FROM users
    `;
    return user ? profileForResponse(user, options) : null;
  });
}

/** Yalnız sunucu-içi sipariş ve faturalama denetimleri için tam profil. */
export const getBillingProfile = (userId) =>
  getProfile(userId, { includeSensitiveFields: true, includeSensitiveIdentity: true });

/**
 * Sipariş ve fatura için gereken kimlik/iletişim alanları.
 * Kayıtta zorunlu değiller; kullanıcı ancak bir ürün edinmeden önce
 * tamamlar. Denetim sunucuda yapılır, arayüzü atlamak işe yaramaz.
 *
 * Yabancı Paddle siparişinde (bkz. isForeignPaddleOrder) yalnız ad, soyad,
 * ülke ve doğrulanmış e-posta gerekir; telefon, adres, posta kodu ve
 * kimlik/pasaport no opsiyoneldir (Paddle faturalama alanlarını toplar).
 * `currency` verilmezse ülkenin varsayılan para birimi esas alınır.
 */
export function missingPurchaseProfileFields(profile, { currency } = {}) {
  const present = (value) => typeof value === "string" && value.trim().length > 0;
  if (isForeignPaddleOrder({
    country: profile?.country,
    signupCountryCode: profile?.signup_country_code,
    currency,
  })) {
    const foreignRequired = {
      name: present(profile?.name),
      surname: present(profile?.surname),
      country: present(profile?.country),
      emailVerified: profile?.email_verified === true,
    };
    return Object.entries(foreignRequired).filter(([, ok]) => !ok).map(([field]) => field);
  }
  const phone = normalizePhone(profile?.phone);
  const required = {
    name: present(profile?.name),
    surname: present(profile?.surname),
    phone: phone && phone.length >= 10 && phone.length <= 15 ? phone : null,
    address: present(profile?.address),
    city: present(profile?.city),
    country: present(profile?.country),
    zip: present(profile?.zip),
    // TC/kimlik no sipariş için zorunlu değil (kurucu kararı 2026-12-21): yalnız faturada görünmesini isteyen girer;
    // girilirse profil kaydında doğrulanır.
  };

  return Object.entries(required)
    .filter(([, value]) => !value)
    .map(([field]) => field);
}

export function assertPurchaseProfileComplete(profile, options = {}) {
  const missingFields = missingPurchaseProfileFields(profile, options);
  if (missingFields.length > 0) {
    const error = new ProfileError("PURCHASE_PROFILE_INCOMPLETE", "Sipariş için profil eksik");
    error.missingFields = missingFields;
    throw error;
  }
}

const comparableProfileValue = (value) => value?.toISOString?.().slice(0, 10) ?? value ?? null;

// Only before-values are retained. They are encrypted before the database
// write and deliberately never returned by the customer profile API.
export const profileChangeBeforeValues = (input, current, next) => Object.fromEntries(
  Object.entries(next)
    .filter(([field, value]) => own(input, field) && comparableProfileValue(current[field]) !== comparableProfileValue(value))
    .map(([field]) => [field, comparableProfileValue(current[field])]),
);

export const profileUniqueConflictCode = (constraint) =>
  constraint === "users_national_id_hash_key" ? "NATIONAL_ID_TAKEN"
    : constraint === "users_phone_hash_key" ? "PHONE_TAKEN" : "IDENTITY_TAKEN";

export async function updateProfile(userId, input) {
  // Panel-API eşdeğerliği: panelde zorunlu alanlar (ad, soyad, ülke) doğrudan çağrıda da boşaltılamaz.
  if (profileRequiredFieldCleared(input)) throw new ProfileError("PROFILE_INVALID");
  try {
    return await withUser(userId, async (tx) => {
      const [current] = await tx`SELECT * FROM users`;
      if (!current) throw new ProfileError("PROFILE_NOT_FOUND");

      const name = own(input, "name") ? optional(input.name, 100) : current.name;
      const surname = own(input, "surname") ? optional(input.surname, 100) : current.surname;
      const city = own(input, "city") ? optional(input.city, 100) : current.city;
      const country = own(input, "country") ? optional(input.country, 100) : current.country;
      const zip = own(input, "zip") ? optional(input.zip, 20) : current.zip;
      const addressPlain = own(input, "address") ? optional(input.address, 500) : null;
      const phonePlain = own(input, "phone") ? optional(input.phone, 30) : null;
      const nationalIdPlain = own(input, "socialSecurityNumber")
        ? optional(input.socialSecurityNumber, 30)
        : null;

      const phoneDigits = own(input, "phone") ? normalizePhone(phonePlain) : null;
      if (phoneDigits && (phoneDigits.length < 10 || phoneDigits.length > 15)) {
        throw new ProfileError("PROFILE_PHONE_INVALID");
      }
      const identityDocument = own(input, "socialSecurityNumber")
        ? (isTurkeyCountry(country) ? normalizeNationalId(nationalIdPlain) : normalizeIdentityDocument(nationalIdPlain))
        : null;
      if (own(input, "socialSecurityNumber") && nationalIdPlain && (
        isTurkeyCountry(country) ? !isValidTurkishNationalId(identityDocument) : !identityDocument
      )) {
        throw new ProfileError(isTurkeyCountry(country) ? "PROFILE_NATIONAL_ID_INVALID" : "PROFILE_IDENTITY_DOCUMENT_INVALID");
      }

      let birthdate = current.birthdate;
      if (own(input, "birthdate")) {
        birthdate = optional(input.birthdate, 10);
        if (birthdate) {
          const parsed = new Date(`${birthdate}T00:00:00Z`);
          if (
            !/^\d{4}-\d{2}-\d{2}$/.test(birthdate) ||
            Number.isNaN(parsed.getTime()) ||
            parsed.toISOString().slice(0, 10) !== birthdate ||
            parsed > new Date()
          ) {
            throw new ProfileError("PROFILE_BIRTHDATE_INVALID");
          }
        }
      }

      let gender = current.gender;
      if (own(input, "gender")) {
        gender = optional(input.gender, 20)?.toUpperCase() ?? null;
        if (gender && !["MALE", "FEMALE", "OTHER"].includes(gender)) {
          throw new ProfileError("PROFILE_INVALID");
        }
      }

      const oldPhoneDigits = normalizePhone(decrypt(current.phone, "users.phone"));
      const phoneChanged = own(input, "phone") && phoneDigits !== oldPhoneDigits;
      const buildFailureNotifications = own(input, "buildFailureNotifications")
        ? input.buildFailureNotifications
        : current.build_failure_notifications;
      if (typeof buildFailureNotifications !== "boolean") {
        throw new ProfileError("PROFILE_INVALID");
      }

      const previousValues = profileChangeBeforeValues(input, {
        name: current.name, surname: current.surname,
        phone: decrypt(current.phone, "users.phone"), address: decrypt(current.address, "users.address"),
        city: current.city, country: current.country, zip: current.zip,
        birthdate: current.birthdate?.toISOString?.().slice(0, 10) ?? current.birthdate,
        gender: current.gender,
        socialSecurityNumber: decrypt(current.social_security_number, "users.social_security_number"),
        buildFailureNotifications: current.build_failure_notifications,
      }, {
        name, surname, phone: own(input, "phone") ? phonePlain : decrypt(current.phone, "users.phone"),
        address: own(input, "address") ? addressPlain : decrypt(current.address, "users.address"),
        city, country, zip, birthdate, gender,
        socialSecurityNumber: own(input, "socialSecurityNumber") ? nationalIdPlain : decrypt(current.social_security_number, "users.social_security_number"),
        buildFailureNotifications,
      });
      if (Object.keys(previousValues).length) {
        await tx`
          INSERT INTO user_profile_change_history (user_id, changed_fields, previous_values)
          VALUES (${current.id}, ${tx.json(Object.keys(previousValues))}, ${encrypt(JSON.stringify(previousValues), "user_profile_change_history.previous_values")})
        `;
      }

      const [updated] = await tx`
        UPDATE users SET
          name = ${name}, surname = ${surname},
          phone = ${own(input, "phone") ? encrypt(phonePlain, "users.phone") : current.phone},
          phone_hash = ${own(input, "phone") ? phoneIndex(phonePlain) : current.phone_hash},
          phone_verified = ${phoneChanged ? false : current.phone_verified},
          address = ${own(input, "address") ? encrypt(addressPlain, "users.address") : current.address},
          city = ${city}, country = ${country}, zip = ${zip}, birthdate = ${birthdate}, gender = ${gender},
          social_security_number = ${own(input, "socialSecurityNumber")
            ? encrypt(nationalIdPlain, "users.social_security_number")
            : current.social_security_number},
          national_id_hash = ${own(input, "socialSecurityNumber")
            ? nationalIdIndex(nationalIdPlain)
            : current.national_id_hash},
          build_failure_notifications = ${buildFailureNotifications},
          updated_at = NOW()
        RETURNING id, email, name, surname, phone, address, city, country, zip,
                  role, status, birthdate, gender, social_security_number,
                  email_verified, phone_verified, created_at,
                  build_failure_notifications
      `;
      return profileForResponse(updated);
    });
  } catch (error) {
    if (error instanceof ProfileError) throw error;
    if (error?.code === "23505") throw new ProfileError(profileUniqueConflictCode(error.constraint));
    throw error;
  }
}
