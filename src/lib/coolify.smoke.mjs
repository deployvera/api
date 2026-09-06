/**
 * Modüller arası çağrı yüzeyi denetimi.
 *
 * `deployments.js`, coolify istemcisini `coolify.X()` biçiminde çağırıyor.
 * JavaScript bunu çalışma anına kadar denetlemediği için, istemcide bir
 * fonksiyon silindiğinde hata ancak kullanıcı düğmeye bastığında ortaya
 * çıkıyor — nitekim `triggerDeploy` bir düzenleme sırasında silindi ve
 * "Yeniden dağıt" düğmesi bozuldu.
 *
 * Bu denetim çağrı yerlerini kaynaktan okuyup her birinin karşılığının
 * gerçekten dışa aktarıldığını doğruluyor. `npm test` ile çalışır.
 */
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const here = dirname(fileURLToPath(import.meta.url));
  .split("\n")
  .join("\n");
const client = await import("./coolify.js");

const used = [...source.matchAll(/coolify\.([a-zA-Z_$][\w$]*)/g)].map((m) => m[1]);
const missing = [...new Set(used)].filter((name) => client[name] === undefined);

if (missing.length > 0) {
  console.error(`✗ coolify.js içinde eksik dışa aktarım: ${missing.join(", ")}`);
  process.exit(1);
}

