import assert from 'node:assert/strict';
if(process.env.NODE_ENV!=='test'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='deployvera_privacy_test')throw Error('Disposable local database only');
const {default:sql}=await import('../config/db.js');
const {saveMeasurementConsent,measurementAllowedForUser}=await import('./measurement-consent.js');
const {withUser}=await import('./db-context.js');const {cancelService}=await import('./services.js');
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
try{
 const {legalPolicies}=await import('./legal-acceptance.js');
 assert.equal(await measurementAllowedForUser(a),false);await saveMeasurementConsent(a,'accepted');assert.equal(await measurementAllowedForUser(a),true);
 await saveMeasurementConsent(a,'accepted');assert.equal((await withUser(a,tx=>tx`SELECT * FROM product_measurement_consents`)).length,1);
 assert.equal((await withUser(a,tx=>tx`SELECT policy_sha256 FROM product_measurement_consents`))[0].policy_sha256,legalPolicies.documents.find(d=>d.slug==='cookie-policy').sha256);
 assert.equal((await withUser(b,tx=>tx`SELECT * FROM product_measurement_consents`)).length,0);
 await saveMeasurementConsent(a,'rejected');assert.equal(await measurementAllowedForUser(a),false);assert.equal((await withUser(a,tx=>tx`SELECT * FROM product_measurement_consents`)).length,2);
 await assert.rejects(()=>saveMeasurementConsent(a,'unknown'));await saveMeasurementConsent(a,'necessary');assert.equal(await measurementAllowedForUser(a),false);
 const suspended='33333333-3333-4333-8333-333333333333',active='44444444-4444-4444-8444-444444444444',foreign='55555555-5555-4555-8555-555555555555';
 assert.equal((await cancelService(a,suspended,'SUSPENDED')).status,'CANCELLED');assert.equal(await cancelService(a,active,'SUSPENDED'),undefined);assert.equal(await cancelService(a,foreign,'SUSPENDED'),undefined);
 console.log('PASS: opt-in, withdrawal, idempotent consent receipts, cross-user RLS, suspended cancellation and status-race protection');
}finally{await sql.end();}
