import express from "express";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import sql from "./config/db.js";
import redisClient from "./config/redis.js";
import { Router } from "express";
import { reqBody } from "./middlewares/auth.js";
import {
  encrypt,
  decrypt,
  phoneIndex,
  nationalIdIndex,
  normalizePhone,
} from "./config/crypto.js";
import {
  startSession,
  rotateSession,
  endSession,
  listSessions,
  revokeSessionById,
  deviceInfoFrom,
  REFRESH_OUTCOME,
} from "./lib/refresh-tokens.js";
import {
  setRefreshCookie,
  clearRefreshCookie,
} from "./lib/cookies.js";

dotenv.config();

const app = express();
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  return next();
});

app.use("/api", router);
const port = process.env.PORT || 3000;

/** Kod 6 haneli; sınırsız deneme kaba kuvvetle kırılabilir olurdu. */
const OTP_MAX_ATTEMPTS = 5;
/** İki gönderim arası bekleme — SMS/e-posta bombardımanını engeller. */
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const IS_DEV = process.env.NODE_ENV !== "production";

/** Panelin göreceği kullanıcı gövdesi. Parola ve şifreli alanlar dışarı çıkmaz. */
const publicUser = (user) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  surname: user.surname,
  role: user.role,
  status: user.status,
  created_at: user.created_at,
});

const generateOtp = () => {
  // Math.random() kriptografik değil; tahmin edilebilir kod üretmemeli.
  return String(crypto.randomInt(100000, 1000000));
};

const hashOtp = ({ otp, userId, purpose, target }) => {
  return crypto
    .createHash("sha256")
    .update(`${OTP_SECRET}:${otp}:${userId}:${purpose}:${target}`)
    .digest("hex");
};

/** Kullanıcı başına tek bekleyen kod; hedef anahtarda tutulmuyor (Redis'e PII yazmayalım). */
const otpKey = (userId, purpose) => `otp:${purpose.toLowerCase()}:${userId}`;
const otpAttemptsKey = (userId, purpose) => `otp:${purpose.toLowerCase()}:${userId}:attempts`;
const otpResendKey = (userId, purpose) => `otp:${purpose.toLowerCase()}:${userId}:resend`;

/**
 */
const otpDestination = ({ email, phone }) => {
  const digits = normalizePhone(phone);
};

/** Veritabanı satırından (telefon şifreli) aynı hedefi üretir. */
const otpDestinationFromRow = (user) =>
  otpDestination({ email: user.email, phone: decrypt(user.phone, "users.phone") });

/** Ekranda tam adres/numara göstermemek için: "yu****@..." / "*******33". */
const maskTarget = (target, channel) => {
  if (channel === "EMAIL") {
    const [name, domain] = target.split("@");
    if (!domain) return target;
    const visible = name.slice(0, 2);
    return `${visible}${"*".repeat(Math.max(1, name.length - 2))}@${domain}`;
  }
  return `${"*".repeat(Math.max(0, target.length - 4))}${target.slice(-4)}`;
};

/**
 * Kod üretir, hash'ini Redis'e yazar ve deneme sayacını sıfırlar.
 * Kayıt ve yeniden gönderim aynı yoldan geçsin diye tek yerde.
 */
  const { channel, target } = otpDestination(user);
  const otp = generateOtp();

  await redisClient.set(otpKey(user.id, purpose), hashOtp({ otp, userId: user.id, purpose, target }), {
    EX: OTP_TTL_SECONDS,
  });
  await redisClient.del(otpAttemptsKey(user.id, purpose));

  }

  return {
    otpSentTo: maskTarget(target, channel),
    otpChannel: channel,
    otpExpiresInSeconds: OTP_TTL_SECONDS,
  };
};

router.get("/health", (req, res) => {
  res.json({ status: "API is working", timestamp: new Date().toISOString() });
});



  try {

    }

  } catch (error) {
  }
});


});
