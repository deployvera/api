import { appSource } from "./app-source.test-helper.mjs";
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import crypto from 'node:crypto';
const source=appSource;
const register=source.slice(source.indexOf('router.post("/register"'),source.indexOf('const otpVerifyIpLimiter'));
assert.ok(register.length>0);assert.doesNotMatch(register,/sendAdminVerifiedUserMail/,'unverified signup must not notify');
const route=source.slice(source.indexOf('router.post("/verify-otp"'),source.indexOf('\n/**\n * Kodu yeniden gönderir.'));
for(const scenario of ['success','invalid','expired','active','race','mail-failure']){
 let handler,activated=false,mailCount=0,nudgeCount=0,mailOptions;
 const user={id:'fixture',email:'fixture@example.invalid',name:'Fixture',status:scenario==='active'?'ACTIVE':'PENDING_VERIFICATION',email_verified:false,created_at:'2026-11-02T10:00:00Z'};
 const sql=async strings=>{
  const q=strings.join('?');if(q.includes('auth_find_by_email'))return[{...user}];
  if(q.includes('customer_ordinal')){assert.equal(activated,true,'ordinal is read after activation');return[{n:'162'}]}
  if(q.includes('auth_mark_verified')){const winner=!activated;activated=true;return[{auth_mark_verified:winner}]}
  throw Error('Unexpected SQL');
 };
 runInNewContext(route,{
  router:{post:(_path,...args)=>{handler=args.at(-1)}},tarpitEmail:()=>()=>{},otpVerifyIpLimiter:()=>{},otpVerifyAccountLimiter:()=>{},reqBody:()=>()=>{},sql,
  redisClient:{get:async()=>scenario==='expired'?null:'correct',incr:async()=>1,expire:async()=>{},del:async()=>{}},otpKey:()=>'',otpAttemptsKey:()=>'',OTP_TTL_SECONDS:300,OTP_MAX_ATTEMPTS:5,
  otpDestinationFromRow:()=>({target:user.email}),hashOtp:()=>scenario==='invalid'?'incorrect':'correct',Buffer,crypto,
  recordMarketingEvent:async()=>{},recordServerJourney:()=>{},authFail:()=>{},clientIp:()=>'127.0.0.1',activateRegistrationSubscriber:async()=>{},awardUserMilestone:async()=>{},
  enqueueOnboardingNudge:async id=>{assert.equal(activated,true,'onboarding note is queued only after activation');assert.equal(id,user.id);nudgeCount++;if(scenario==='mail-failure')throw Error('fixture queue failure')},
  sendAdminVerifiedUserMail:async options=>{assert.equal(activated,true,'notification follows committed activation');mailCount++;mailOptions=options;if(scenario==='mail-failure')throw Error('fixture SMTP failure')},
  issueToken:()=>({token:'fixture-token',expiresInSeconds:600}),startSession:async()=>({token:'fixture-refresh',ttlSeconds:600}),deviceInfoFrom:()=>({}),setRefreshCookie:()=>{},publicUser:u=>u,
  console:{warn:()=>{}},Date,
 });
 const response=()=>({statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}});
 const replies=Array.from({length:scenario==='race'?2:1},response);await Promise.all(replies.map(res=>handler({body:{email:user.email,otp:'123456'}},res)));
 if(['success','race','mail-failure'].includes(scenario)){assert.equal(mailCount,1);assert.equal(mailOptions.user.status,'ACTIVE');assert.equal(mailOptions.user.email_verified,true);assert.equal(replies.filter(r=>r.statusCode===200).length,1);assert.equal(mailOptions.registeredAt,user.created_at);assert.equal(mailOptions.customerNumber,162);assert.ok(mailOptions.verifiedAt instanceof Date)}
 else{assert.equal(mailCount,0);assert.equal(replies[0].statusCode,400)}
 assert.equal(nudgeCount,['success','race','mail-failure'].includes(scenario)?1:0,'one onboarding note per activated account');
 console.log('✓ verification notification: '+scenario);
}
// Guard the actual sender without invoking SMTP or depending on delivery config.
const mailer=readFileSync(new URL('./mailer.js',import.meta.url),'utf8');
const sender=mailer.match(/export const sendAdminVerifiedUserMail = ([\s\S]*?\n};)/)[1];
let deliveries=0;const send=runInNewContext('('+sender.slice(0,-1)+')',{Promise,adminVerifiedUserTemplate:x=>x,sendAdminNotification:async()=>{deliveries++;return{delivered:true}}});
await send({user:{status:'PENDING_VERIFICATION',email_verified:false}});await send({user:{status:'ACTIVE',email_verified:false}});assert.equal(deliveries,0);await send({user:{status:'ACTIVE',email_verified:true}});assert.equal(deliveries,1);
console.log('PASS: signup silent, OTP invalid/expired/replay silent, concurrent activation only one notification, SMTP failure does not fail verification, sender rejects unverified accounts');

// Kullanıcının "Bizi nereden duydunuz?" beyanı yönetici mailinde ayrı satırda görünür
{
  const { adminVerifiedUserTemplate } = await import("./mailer.js");
  const base = { email: "a@example.invalid", created_at: "2026-12-21T08:00:00Z" };
  const declared = adminVerifiedUserTemplate({ user: { ...base, source: "linkedin", medium: "self_reported", campaign: "Ahmet'in gönderisi", referrer_host: "" } });
  assert.match(declared.text, /Beyanı \(Bizi nereden duydunuz\?\): LinkedIn · “Ahmet'in gönderisi”/);
  assert.match(declared.text, /Nereden geldi: Doğrudan \(direct\)/);
  const silent = adminVerifiedUserTemplate({ user: { ...base, source: "google", medium: "organic", referrer_host: "www.google.com" } });
  assert.match(silent.text, /Beyanı \(Bizi nereden duydunuz\?\): Yanıtlamadı/);
  assert.match(silent.text, /Nereden geldi: www\.google\.com \(google \/ organic\)/);
}
