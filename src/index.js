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




  } catch (error) {
  }
});

  try {

    const [{ auth_identity_exists: exists }] = await sql`
      SELECT auth_identity_exists(${email}, ${phoneHash}, ${nationalIdHash})
    `;

    if (exists) {
      return res.status(400).json({
        status: "User already exists",
        code: "IDENTITY_TAKEN",
      });
    }


    // TC kimlik, telefon ve adres geri döndürülebilir olmalı — hash'lenemez,
    // bu yüzden şifreleyerek yazıyoruz. Anahtar veritabanında değil.




    res.status(201).json({
      status: "User registered successfully. OTP sent for verification.",
      timestamp: new Date().toISOString(),
      ...otpInfo,
    });
  } catch (error) {
    res.status(500).json({ status: "Error registering user", error: error.message });
  }
});

  const { email, otp } = req.body;
  const purpose = "REGISTER";

  try {
    const [user] = await sql`SELECT * FROM auth_find_by_email(${email})`;

      return res.status(400).json({
      });
    }

    const storedHash = await redisClient.get(otpKey(user.id, purpose));
    if (!storedHash) {
      return res.status(400).json({ status: "Invalid or expired OTP", code: "OTP_EXPIRED" });
    }

    // Denemeyi önce sayıyoruz: doğrulama başarısız olsa da sayaç artmalı.
    const attempts = await redisClient.incr(otpAttemptsKey(user.id, purpose));
    if (attempts === 1) {
      await redisClient.expire(otpAttemptsKey(user.id, purpose), OTP_TTL_SECONDS);
    }

    if (attempts > OTP_MAX_ATTEMPTS) {
      // Hak bitti: kodu düşürüyoruz, kullanıcı yeni kod istemek zorunda.
      await redisClient.del(otpKey(user.id, purpose));
      return res.status(429).json({
        status: "Too many attempts. Request a new code.",
        code: "TOO_MANY_ATTEMPTS",
        attemptsLeft: 0,
      });
    }

    const { target } = otpDestinationFromRow(user);
    const givenHash = hashOtp({ otp, userId: user.id, purpose, target });

    const given = Buffer.from(givenHash);
    const want = Buffer.from(storedHash);
    const matches = given.length === want.length && crypto.timingSafeEqual(given, want);

    if (!matches) {
      return res.status(400).json({
        status: "Invalid or expired OTP",
        code: "OTP_INVALID",
        attemptsLeft: OTP_MAX_ATTEMPTS - attempts,
      });
    }

    const [{ auth_mark_verified: verified }] = await sql`
      SELECT auth_mark_verified(${user.id})
    `;

    if (!verified) {
      return res.status(400).json({
        status: "Account is already verified",
        code: "ALREADY_VERIFIED",
      });
    }

    await redisClient.del(otpKey(user.id, purpose));
    await redisClient.del(otpAttemptsKey(user.id, purpose));


    res.json({
      status: "OTP verified successfully",
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({ status: "Error verifying OTP", error: error.message });
  }
});

/**
 * Kodu yeniden gönderir. Doğrulama ekranındaki "kod gelmedi" durumu için
 * gerekli — bu olmadan kullanıcının kodu kaybetmesi çıkmaz sokak oluyor.
 */
  const { email } = req.body;
  const purpose = "REGISTER";

  try {
    }
    }

    // NX: anahtar yoksa yazılır. Yazılamadıysa bekleme süresi dolmamış.
    const allowed = await redisClient.set(otpResendKey(user.id, purpose), "1", {
      EX: OTP_RESEND_COOLDOWN_SECONDS,
      NX: true,
    });


    );

  } catch (error) {
    res.status(500).json({ status: "Error resending OTP", error: error.message });
  }
});






  }

  }

  }

  try {

    }


  console.log(`Server is running on port ${port}`);
});
