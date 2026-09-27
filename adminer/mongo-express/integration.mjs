// Run against disposable MongoDB and Redis only; defaults match local test ports.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { MongoClient } from 'mongodb';
import { createClient } from 'redis';
const mongo = await MongoClient.connect('mongodb://testadmin:test-only@127.0.0.1:27019/?authSource=admin');
const redis = createClient({ url: 'redis://127.0.0.1:6389' }); await redis.connect();
await mongo.db('gui_test').collection('items').updateOne({name:'demo'},{$set:{name:'demo'}},{upsert:true});
const gateway=spawn(process.execPath,['gateway.mjs'],{cwd:new URL('.',import.meta.url),env:{...process.env,REDIS_HOST:'127.0.0.1',REDIS_PORT:'6389',DB_ADMIN_SESSION_TTL_SECONDS:'8'},stdio:'ignore'});
try {
  await new Promise(resolve=>setTimeout(resolve,1000));
  const ticket=crypto.randomBytes(32).toString('base64url');
  await redis.set(`mongoadmin:ticket:${ticket}`,JSON.stringify({host:'localhost',port:27019,database:'gui_test',username:'testadmin',password:'test-only'}),{EX:30});
  const base='http://127.0.0.1:8081';
  const entry=await fetch(`${base}/mongo/?ticket=${ticket}`,{redirect:'manual'});
  assert.equal(entry.status,303,await entry.clone().text());
  const path=entry.headers.get('location'); const cookie=entry.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${base}/mongo/?ticket=${ticket}`)).status,403,'ticket replay');
  assert.equal((await fetch(base+path)).status,403,'missing cookie');
  const page=await fetch(base+path,{headers:{cookie}});assert.equal(page.status,200);assert.match(await page.text(),/gui_test/);
  assert.equal((await fetch(base+path,{method:'POST',headers:{cookie,origin:'https://evil.example'}})).status,403,'cross-site mutation');
  const jar = new Map([[cookie.split('=')[0], cookie.split('=')[1]]]);
  for (const item of page.headers.getSetCookie()) { const pair=item.split(';')[0]; const at=pair.indexOf('='); jar.set(pair.slice(0,at),pair.slice(at+1)); }
  const authCookies=[...jar].map(([k,v])=>`${k}=${v}`).join('; ');
  const collectionPage=await fetch(base+path+'db/gui_test/items',{headers:{cookie:authCookies}});
  const html=await collectionPage.text();
  const csrf=html.match(/name="_csrf" value="([^"]+)"/)?.[1]; assert.ok(csrf,'CSRF token rendered');
  const documentId=crypto.randomBytes(8).toString('hex');
  const mutate=async(fields,suffix='')=>fetch(base+path+'db/gui_test/items'+suffix,{method:'POST',redirect:'manual',headers:{cookie:authCookies,origin:'https://db.deployvera.com','content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({_csrf:csrf,...fields})});
  assert.equal((await mutate({document:JSON.stringify({_id:documentId,name:'added'})})).status,302);
  assert.equal((await mongo.db('gui_test').collection('items').findOne({_id:documentId})).name,'added');
  await mutate({_method:'put',document:JSON.stringify({_id:documentId,name:'edited'})},'/'+encodeURIComponent(JSON.stringify(documentId)));
  assert.equal((await mongo.db('gui_test').collection('items').findOne({_id:documentId})).name,'edited');
  await mutate({_method:'delete'},'/'+encodeURIComponent(JSON.stringify(documentId)));
  assert.equal(await mongo.db('gui_test').collection('items').findOne({_id:documentId}),null);
  const users=await mongo.db('gui_test').command({usersInfo:1});
  const scoped=users.users.find(u=>u.user.startsWith('dv_browser_'));assert.ok(scoped);assert.deepEqual(scoped.roles,[{role:'readWrite',db:'gui_test'}]);
  await new Promise(resolve=>setTimeout(resolve,8200));assert.equal((await fetch(base+path,{headers:{cookie}})).status,403,'expired session');
  console.log('PASS: Mongo Express opens and document create/edit/delete succeed; replay, missing cookie, cross-site mutation and expiry denied; database-scoped user verified.');
} finally { gateway.kill();await new Promise(resolve=>setTimeout(resolve,1000));await mongo.close();await redis.quit(); }
