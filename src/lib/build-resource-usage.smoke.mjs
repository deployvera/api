import assert from'node:assert/strict';import{buildHelperResourceReport,makeBuildResourceUsage}from'./build-resource-usage.js';
const now=Date.now(),at=new Date(now).toISOString(),id='owned-build-123';
const data={system:{info:{t:6}},history:[{created:at,stats:[{n:id,c:10,m:128},{n:'other-build',c:95,m:8192},{n:'owned-runtime',c:30,m:256}]}]};
const build={id,status:'in_progress',startedAt:at};const report=buildHelperResourceReport(data,build,now);
assert.equal(report.current.cpuVcpu,.6);assert.equal(report.current.memoryMb,128);assert.equal(report.scope,'BUILD_HELPER_ONLY');assert.equal(report.samples.length,1);assert.ok(!JSON.stringify(report).includes('other-build'));assert.ok(!JSON.stringify(report).includes('owned-runtime'));
assert.equal(buildHelperResourceReport(data,{...build,id:'missing-build'},now).current,null);
assert.equal(buildHelperResourceReport(data,{...build,status:'finished'},now).current,null);
// Sentinel örnekleri 10 dk aralıklı gelir: 4 dk eski nokta hâlâ güncel, 15 dk'dan eskisi bayat sayılır.
assert.notEqual(buildHelperResourceReport(data,build,now+240000).current,null);assert.equal(buildHelperResourceReport(data,build,now+16*60000).current,null);
let telemetryReads=0;const usage=makeBuildResourceUsage({getBuild:async uid=>{if(uid!=='owner')throw Error('denied');return{...build,status:'queued'}},loadUsage:async()=>{telemetryReads++;return data}});
await assert.rejects(usage('other','dep',id));assert.equal(telemetryReads,0);assert.equal((await usage('owner','dep',id)).current,null);assert.equal(telemetryReads,0);
console.log('PASS: exact build/container attribution, runtime/neighbors excluded, scope explicit, CPU normalized to vCPU, stale/absent samples not zero, ownership before telemetry, queued builds make no telemetry read');
