import assert from 'node:assert/strict';import crypto from 'node:crypto';import{legalPolicies,validateLegalAcceptance,readLegalAcceptance}from './legal-acceptance.js';
for(const input of [undefined,{accepted:false},{accepted:'true',version:legalPolicies.version}])assert.throws(()=>validateLegalAcceptance(input,'SERVICE_FREE'),{code:'LEGAL_ACCEPTANCE_REQUIRED'});
assert.throws(()=>validateLegalAcceptance({accepted:true,version:'old'},'SERVICE_PAID'),{code:'LEGAL_VERSION_CHANGED'});
assert.throws(()=>validateLegalAcceptance({accepted:true,privacyAcknowledged:false,version:legalPolicies.version},'REGISTER'),{code:'LEGAL_ACCEPTANCE_REQUIRED'});
const free=validateLegalAcceptance({accepted:true,version:legalPolicies.version,documents:[{sha256:'forged'}]},'SERVICE_FREE');assert.deepEqual(free.documents.map(d=>d.slug),['terms-of-service','acceptable-use']);
for(const doc of legalPolicies.documents){const{sha256,...snapshot}=doc;assert.equal(crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),sha256)}
let status=0;const res={status(n){status=n;return this},json(){}};assert.equal(readLegalAcceptance({body:{}},res,'REGISTER'),null);assert.equal(status,400);
console.log('PASS: explicit contract acceptance, separate privacy acknowledgement, stale-version rejection, server-owned document snapshots');
