import { appSource } from "./app-source.test-helper.mjs";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createAuthMailGuard,authMailSuppressionKey,AUTH_MAIL_RESERVE} from './auth-mail-guard.js';
let calls=[],reason='ALLOWED',offline=false;
const redis={eval:async(script,options)=>{calls.push(options);assert.equal(script,AUTH_MAIL_RESERVE);if(offline)throw Error('offline');return reason;},set:async(...args)=>calls.push(args)};
const guard=createAuthMailGuard(redis);
assert.equal((await guard.reserve('User@Example.com','1.2.3.4')).allowed,true);
assert.equal((await guard.reserve(' user@example.com ','1.2.3.4')).allowed,true);
assert.deepEqual(calls[0].keys,calls[1].keys);assert.ok(!JSON.stringify(calls).includes('example.com'));
for(const denied of ['SUPPRESSED','COOLDOWN','BUDGET']){reason=denied;assert.equal((await guard.reserve('user@example.com','1.2.3.4')).allowed,false);}
offline=true;assert.equal((await guard.reserve('user@example.com')).reason,'GUARD_UNAVAILABLE');
calls=[];await guard.failed('user@example.com',{command:'AUTH',responseCode:535});await guard.failed('user@example.com',{command:'MAIL FROM',responseCode:550});assert.equal(calls.length,0);
await guard.failed('user@example.com',{command:'RCPT TO',responseCode:550});assert.equal(calls[0][0],authMailSuppressionKey('user@example.com'));assert.equal(calls[0][2].EX,86400);
// A blocked resend must not invalidate an already delivered code or reset link.
const source=appSource;
const issue=source.match(/const issueOtp = (async[\s\S]*?)\n};/)[1];
let mutations=0,sends=0;
const fn=runInNewContext(`(${issue}\n})`,{isRecipientSuppressed:async()=>false,otpDestination:()=>({channel:'EMAIL',target:'user@example.com'}),checkEmailDomain:async()=>({ok:true}),console:{warn(){}},reserveAuthMail:async()=>({allowed:false}),maskTarget:()=> 'u***@example.com',OTP_TTL_SECONDS:600,generateOtp:()=>{mutations++;},redisClient:{set:()=>{mutations++;},del:()=>{mutations++;}},sendOtpMail:()=>{sends++;}});
assert.equal((await fn({email:'user@example.com'},'REGISTER',{ip:'1.2.3.4'})).otpDelivered,false);assert.equal(mutations,0);assert.equal(sends,0);
// An unreachable mail domain (no MX/A) stops the code before the budget, Redis and SMTP.
let deadMutations=0,deadSends=0,deadBudget=0;
const dead=runInNewContext(`(${issue}\n})`,{isRecipientSuppressed:async()=>false,otpDestination:()=>({channel:'EMAIL',target:'user@nomail.example'}),checkEmailDomain:async()=>({ok:false,reason:'EMAIL_DOMAIN_UNREACHABLE'}),console:{warn(){}},reserveAuthMail:async()=>{deadBudget++;return{allowed:true}},maskTarget:()=>'u***@nomail.example',OTP_TTL_SECONDS:600,generateOtp:()=>{deadMutations++;return '123456'},redisClient:{set:()=>{deadMutations++;},del:()=>{deadMutations++;}},sendOtpMail:async()=>{deadSends++;return{delivered:true}}});
assert.equal((await dead({email:'user@nomail.example'},'REGISTER',{ip:'1.2.3.4'})).otpDelivered,false);assert.deepEqual([deadMutations,deadSends,deadBudget],[0,0,0]);
const reset=fs.readFileSync(new URL('./password-reset.js',import.meta.url),'utf8');assert.ok(reset.indexOf('reserveAuthMail(user.email, ip)')<reset.indexOf('SELECT auth_reset_invalidate'));
for(const route of ['register','resend-otp','forgot-password'])assert.ok(source.includes(`router.post("/${route}", ${route === 'resend-otp' ? '' : 'tarpitFloor, '}authMailIpLimiter, authMailDailyIpLimiter,`));
console.log('PASS shared auth-mail budgets, normalized private keys, fail-closed storage, recipient-only rejection backoff, and blocked resend preserves valid OTP/reset tokens');
// Denetim auth-mail-guard/recipient-budget-unauthenticated-exhaustion: tek anonim IP, sahibin alıcı bütçesini tüketememeli.
{
  const { AUTH_MAIL_LIMITS } = await import('./auth-mail-guard.js');
  const max = name => Number(source.match(new RegExp(`name: "${name}", max: (\\d+)`))[1]);
  assert.ok(AUTH_MAIL_LIMITS[0][0] > max('auth-mail-request-ip'), 'saatlik alıcı bütçesi IP başına saatlik sınırdan büyük olmalı');
  assert.ok(AUTH_MAIL_LIMITS[1][0] > max('auth-mail-request-ip-day'), 'günlük alıcı bütçesi IP başına günlük sınırdan büyük olmalı');
  assert.ok(AUTH_MAIL_LIMITS[0][0] > AUTH_MAIL_LIMITS[2][0] && AUTH_MAIL_LIMITS[1][0] > AUTH_MAIL_LIMITS[3][0], 'alıcı bütçesi guard içindeki IP bütçesinden büyük olmalı');
  for (const name of ['reset-request-account', 'resend-account'])
    assert.match(source, new RegExp(`name: "${name}"[^\\n]*keyFrom: ipAndEmail`), `${name} sınırlayıcısı yalnız e-postaya değil IP+e-postaya anahtarlanmalı`);
}
console.log('PASS anonymous single-IP requests cannot exhaust a victim recipient budget or email-keyed limiter');
