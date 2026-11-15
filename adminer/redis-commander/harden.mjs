// Docker derlemesinde (npm ci sonrası) bir kez çalışır.
// Upstream şablonu/paketi değişirse derleme bilerek kırılır: yükseltmeden önce gözden geçirin.
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';

const commander = new URL('./node_modules/redis-commander/', import.meta.url);

// 1) Tek bağlantılık oturumda "Add Server" menüsü anlamsız (sunucu tarafında
//    /login zaten 403 döner); arayüzden kaldır.
const home = new URL('web/views/home/home.ejs', commander);
const source = readFileSync(home, 'utf8');
const addServer = /^\s*<li><a data-toggle="modal" href="#addServerModal">.*Add Server<\/a><\/li>\r?\n/m;
if (!addServer.test(source)) throw new Error('Redis Commander "Add Server" menu changed: review before upgrading');
writeFileSync(home, source.replace(addServer, ''));

// 2) lib/app.js json-viewer varlıklarını kendi iç node_modules'ünden sunuyor;
//    npm bağımlılığı üst dizine taşıdığında (hoisting) 404 olur.
const nested = new URL('node_modules/jquery.json-viewer', commander);
const hoisted = new URL('./node_modules/jquery.json-viewer/json-viewer/jquery.json-viewer.js', import.meta.url);
if (!existsSync(hoisted)) throw new Error('jquery.json-viewer is missing: review before upgrading');
if (!existsSync(nested)) {
  mkdirSync(new URL('node_modules/', commander), { recursive: true });
  symlinkSync('../../jquery.json-viewer', nested, 'dir');
}
