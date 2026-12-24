// GlitchTip/Sentry başlatma: ESM'de OpenTelemetry kancaları diğer modüllerden ÖNCE kurulmalı.
// Docker CMD ve npm start `node --import ./src/instrument.js src/index.js` ile çalıştırır; index.js de ilk satırda
// aynı dosyayı içe aktarır (modül önbelleği sayesinde tek sefer çalışır).
// .env yerelde burada da okunur (dotenv mevcut ortam değişkenlerini ezmez); üretimde değerler Coolify'dan gelir.
import dotenv from "dotenv";
import { initGlitchtip } from "./lib/glitchtip/sentry.js";

dotenv.config({ quiet: true });
initGlitchtip();
