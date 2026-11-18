import crypto from 'node:crypto';

const hash = value => crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
export const authMailRecipientHash = hash;
export const authMailSuppressionKey = email => `auth-mail:v1:suppressed:${hash(email)}`;
// One atomic decision shared by signup, OTP resend and password-reset requests.
export const AUTH_MAIL_RESERVE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 'SUPPRESSED' end
if redis.call('EXISTS', KEYS[2]) == 1 then return 'COOLDOWN' end
for i=3,8 do
 if tonumber(redis.call('GET',KEYS[i]) or '0') >= tonumber(ARGV[(i-3)*2+1]) then return 'BUDGET' end
end
redis.call('SET',KEYS[2],'1','EX',300)
for i=3,8 do
 local n=redis.call('INCR',KEYS[i])
 if n==1 then redis.call('EXPIRE',KEYS[i],ARGV[(i-3)*2+2]) end
end
return 'ALLOWED'`;

// Default budgets: [limit, ttlSeconds] for recipient hour/day, IP hour/day, global hour/day.
// The recipient budget is deliberately larger than the route-level per-IP mail limiters
// (6/h, 15/day in index.js): a single anonymous IP must never be able to exhaust a victim's
// recovery/OTP budget (audit auth-mail-guard/recipient-budget-unauthenticated-exhaustion).
export const AUTH_MAIL_LIMITS = [[8,3600],[20,86400],[5,3600],[12,86400],[100,3600],[500,86400]];
// Newsletter confirmation mail lives in its own key space and budget so bot
// traffic on the public footer form can never exhaust OTP/reset capacity.
export const NEWSLETTER_CONFIRM_LIMITS = [[1,3600],[2,86400],[5,3600],[12,86400],[60,3600],[300,86400]];

export function createAuthMailGuard(redis, { namespace = 'auth-mail', limits = AUTH_MAIL_LIMITS } = {}) {
  return {
    async reserve(email, ip = 'unknown') {
      const recipient=hash(email), source=hash(ip || 'unknown');
      const keys=[authMailSuppressionKey(email),`${namespace}:v1:cooldown:${recipient}`,
        `${namespace}:v1:recipient-hour:${recipient}`,`${namespace}:v1:recipient-day:${recipient}`,
        `${namespace}:v1:ip-hour:${source}`,`${namespace}:v1:ip-day:${source}`,
        `${namespace}:v1:global-hour`,`${namespace}:v1:global-day`];
      try {
        const reason=await redis.eval(AUTH_MAIL_RESERVE,{keys,arguments:limits.flat().map(String)});
        return {allowed:reason==='ALLOWED',reason};
      } catch { return {allowed:false,reason:'GUARD_UNAVAILABLE'}; }
    },
    async failed(email,error) {
      // Only a permanent rejection at RCPT identifies a bad recipient. An SMTP
      // login/outage/sender-policy error must never suppress innocent recipients.
      if (String(error?.command||'').toUpperCase().startsWith('RCPT') &&
          [550,551,553].includes(Number(error?.responseCode))) {
        await redis.set(authMailSuppressionKey(email),'SMTP_RECIPIENT_REJECTED',{EX:86400});
      }
    },
  };
}
let guard;
async function configuredGuard() {
  if (!guard) {
    const {default:redis}=await import('../config/redis.js');
    guard=createAuthMailGuard(redis);
  }
  return guard;
}
export async function reserveAuthMail(email,ip) {
  try {
    const {default:sql}=await import('../config/db.js');
    const rows=await sql`SELECT 1 FROM auth_mail_suppressions WHERE email_hash=${hash(email)} LIMIT 1`;
    if(rows.length) return {allowed:false,reason:'SUPPRESSED'};
    return (await configuredGuard()).reserve(email,ip);
  } catch {return {allowed:false,reason:'GUARD_UNAVAILABLE'};}
}
let newsletterGuard;
/** Same address denylist as auth mail, but separate cooldown/budget counters. */
export async function reserveNewsletterConfirmMail(email,ip) {
  try {
    const {default:sql}=await import('../config/db.js');
    const rows=await sql`SELECT 1 FROM auth_mail_suppressions WHERE email_hash=${hash(email)} LIMIT 1`;
    if(rows.length) return {allowed:false,reason:'SUPPRESSED'};
    if(!newsletterGuard){const {default:redis}=await import('../config/redis.js');newsletterGuard=createAuthMailGuard(redis,{namespace:'newsletter-confirm',limits:NEWSLETTER_CONFIRM_LIMITS});}
    return newsletterGuard.reserve(email,ip);
  } catch {return {allowed:false,reason:'GUARD_UNAVAILABLE'};}
}
export async function recordAuthMailFailure(email,error) {try {await (await configuredGuard()).failed(email,error);}catch{/* A provider failure must not trigger a retry storm. */}}
