import assert from 'node:assert/strict';import postgres from 'postgres';import crypto from 'node:crypto';import{createService,priceForBillingCycle,listPlans}from './services.js';import{validateLegalAcceptance,legalPolicies}from './legal-acceptance.js';
if(process.env.NODE_ENV!=='test'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='deployvera_freemium_release')throw Error('Disposable local database required');
const owner=postgres({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),username:'tiramisu',password:process.env.DB_OWNER_PASSWORD,database:process.env.DB_NAME});
let id;let original;
try{
 [original]=await owner`SELECT * FROM plans WHERE id='container-basic'`;
 await owner`UPDATE plans SET monthly_price_usd=4,yearly_price_usd=3.5,monthly_price_eur=4.5,yearly_price_eur=4 WHERE id='container-basic'`;
 const[user]=await owner`INSERT INTO users(email,password,country,status,email_verified)VALUES(${'currency-'+crypto.randomUUID()+'@example.test'},'fixture','TR','ACTIVE',true)RETURNING id`;id=user.id;
 await assert.rejects(createService(id,{planId:'container-free'}),{code:'FREE_PLAN_ENDPOINT_REQUIRED'});
 await assert.rejects(createService(id,{planId:'container-basic',currency:'GBP'}),{code:'INVALID_CURRENCY'});
 const acceptance=validateLegalAcceptance({version:legalPolicies.version,accepted:true},'SERVICE_PAID');
 const service=await createService(id,{planId:'container-basic',billingCycle:'YEARLY',currency:'EUR',legalAcceptance:acceptance});
 assert.equal(service.currency,'EUR');assert.equal(Number(service.unit_price),48*(1-Number(service.discount_percent)/100));assert.equal(service.app_quota,3);
 const [receipt]=await owner`SELECT * FROM legal_acceptances WHERE service_id=${service.id}`;assert.equal(receipt.metadata.currency,'EUR');assert.equal(Number(receipt.metadata.unitPrice),Number(service.unit_price));
 const plans=await listPlans({currency:'EUR'});const starter=plans.find(p=>p.id==='container-basic');assert.equal(Number(starter.monthly_price),4.5);assert.equal(starter.currency,'EUR');
 const [invoice]=await owner`SELECT * FROM invoice_create_for_service(${service.id},'Currency fixture',${Number(service.unit_price)},20,7,NOW(),NOW()+interval '1 year')`;
 assert.equal(invoice.currency,'EUR');assert.equal(Number(invoice.total),Math.round(Number(service.unit_price)*1.2*100)/100);
 console.log('PASS: selected EUR survives country default, annual amount and discount, canonical acceptance receipt, invoice and tax; unsupported currency and paid-route free activation rejected');
}finally{
 if(id){await owner`DELETE FROM invoices WHERE user_id=${id}`;await owner`DELETE FROM users WHERE id=${id}`}
 if(original)await owner`UPDATE plans SET monthly_price_usd=${original.monthly_price_usd},yearly_price_usd=${original.yearly_price_usd},monthly_price_eur=${original.monthly_price_eur},yearly_price_eur=${original.yearly_price_eur} WHERE id='container-basic'`;
 await owner.end();process.exitCode=process.exitCode??0;
 // The application pool stays alive by design; close it in this isolated test.
 const{default:sql}=await import('../config/db.js');await sql.end();
}
