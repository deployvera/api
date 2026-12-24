import {legalPolicies} from "./legal-acceptance.js";
import {withUser} from './db-context.js';
export const MEASUREMENT_POLICY_VERSION='measurement-2026-12-08';
export const validMeasurementChoice=value=>['accepted','necessary','rejected'].includes(value);
export async function saveMeasurementConsent(userId,choice){
 if(!validMeasurementChoice(choice))throw new TypeError('Invalid measurement choice');
 return withUser(userId,async tx=>{
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'measurement-consent:'+userId},0))`;
  const [current]=await tx`SELECT choice,policy_version FROM product_measurement_consents WHERE user_id=${userId} ORDER BY recorded_at DESC LIMIT 1`;
  if(current?.choice===choice&&current.policy_version===MEASUREMENT_POLICY_VERSION)return;
  await tx`INSERT INTO product_measurement_consents(user_id,choice,policy_version,policy_sha256) VALUES(${userId},${choice},${MEASUREMENT_POLICY_VERSION},${legalPolicies.documents.find(d=>d.slug==="cookie-policy").sha256})`;
 });
}
export async function readMeasurementConsent(userId){
 if(!userId)return null;
 const [current]=await withUser(userId,tx=>tx`SELECT choice,policy_version FROM product_measurement_consents WHERE user_id=${userId} ORDER BY recorded_at DESC LIMIT 1`);
 return current??null;
}
export async function measurementAllowedForUser(userId){
 const current=await readMeasurementConsent(userId);
 return current?.choice==='accepted'&&current.policy_version===MEASUREMENT_POLICY_VERSION;
}
