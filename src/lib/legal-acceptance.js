import {readFileSync} from 'node:fs';
export const legalPolicies=JSON.parse(readFileSync(new URL('./legal-policies.json',import.meta.url),'utf8'));
export class LegalAcceptanceError extends Error{constructor(code){super(code);this.code=code}}
export function validateLegalAcceptance(input,context){
 if(!legalPolicies.contexts[context])throw new LegalAcceptanceError('LEGAL_CONTEXT_INVALID');
 if(input?.accepted!==true||(context==='REGISTER'&&input.privacyAcknowledged!==true))throw new LegalAcceptanceError('LEGAL_ACCEPTANCE_REQUIRED');
 if(input.version!==legalPolicies.version)throw new LegalAcceptanceError('LEGAL_VERSION_CHANGED');
 return {version:legalPolicies.version,documents:legalPolicies.documents.filter(d=>legalPolicies.contexts[context].includes(d.slug))};
}
export function readLegalAcceptance(req,res,context){try{return validateLegalAcceptance(req.body?.legalAcceptance,context)}catch(error){res.status(error.code==='LEGAL_VERSION_CHANGED'?409:400).json({code:error.code,status:error.code,policyVersion:legalPolicies.version});return null}}
export async function recordLegalAcceptance(tx,userId,context,acceptance,serviceId=null,metadata={}){
 if(!acceptance)return;
 await tx`INSERT INTO legal_acceptances(user_id,service_id,context,policy_version,documents,metadata)
 VALUES(${userId},${serviceId},${context},${acceptance.version},${tx.json(acceptance.documents)},${tx.json({...metadata,termsAccepted:true,...(context==="REGISTER"?{privacyNoticeAcknowledged:true}:{})})}) ON CONFLICT DO NOTHING`;
}
