import {readFileSync, writeFileSync} from 'node:fs';
const path = new URL('./node_modules/mongo-express/lib/router.js', import.meta.url);
let source = readFileSync(path, 'utf8');
const start = source.indexOf('    if (mongo === null) {');
const end = source.indexOf('    res.locals.baseHref', start);
if (start < 0 || end < 0) throw new Error('Mongo Express login guard changed: review before upgrading');
// Never expose the upstream connection editor if initialization fails.
source = source.slice(0, start) + "    if (mongo === null) return res.status(503).send('Database unavailable. Reopen Manage from DeployVera.');\n" + source.slice(end);
writeFileSync(path, source);
