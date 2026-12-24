// Kaynak metnini okuyan testler için: yönetim uçları src/admin/routes.js'e ayrıldı, ikisi birlikte denetlenir.
import { existsSync, readFileSync } from "node:fs";

const admin = new URL("../admin/routes.js", import.meta.url);
export const appSource = readFileSync(new URL("../index.js", import.meta.url), "utf8")
  + (existsSync(admin) ? readFileSync(admin, "utf8") : "");
