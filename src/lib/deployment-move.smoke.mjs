import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source = readFileSync(new URL('./deployments.js', import.meta.url), 'utf8');
const syncSource = source.match(/(async function syncResourceMove[\s\S]*?\n})\n/)[1];
const original = { id: 'deployment', service_id: 'target', coolify_app_uuid: 'app',
  resource_move_source_service_id: 'source', resource_move_source_environment_uuid: 'old-env',
  resource_move_job_uuid: 'replacement-job', resource_move_expires_at: new Date(Date.now() + 10 * 60_000),
  resource_move_requires_host_proof: true, resource_move_verified_at: new Date(),
};
for (const [name, overrides, jobStatus, healthy, expected] of [
  ['queued old healthy container', {}, 'queued', true, 'STARTING'],
  ['finished but no host proof', { resource_move_verified_at: null }, 'finished', true, 'STARTING'],
  ['finished but unhealthy', {}, 'finished', false, 'STARTING'],
  ['finished missing dependency proof', {}, 'finished', true, 'STARTING'],
  ['finished and proven', {}, 'finished', true, null],
  ['nonpool move', { resource_move_verified_at: null, resource_move_requires_host_proof: false }, 'finished', true, null],
  ['failed replacement rolls back', {}, 'failed', false, 'STARTING'],
  ['expired queued job cancels first', { resource_move_expires_at: new Date(0) }, 'queued', true, 'STARTING'],
  ['failed rollback stays blocked', { resource_move_rolling_back: true }, 'failed', false, 'FAILED'],
]) {
  const current = { ...original, ...overrides };
  const writes = [], calls = [], reconciles = [];
  const sync = runInNewContext(`(${syncSource})`, {
    Date, console,
    linkedResourceMovesVerified: async () => name !== 'finished missing dependency proof',
    moveLinkedResources: async () => {},
    acquireServiceMutationLocks: async (ids, exception) => {
      assert.deepEqual([...ids], ['target', 'source']); assert.equal(exception, 'deployment');
      return { serviceIds: ids, token: 'lock' };
    },
    releaseServiceMutationLocks: async () => calls.push('unlock'),
    findDeployment: async () => current,
    findService: async () => ({ id: 'source' }),
    deploymentResourceShare: () => ({ cpus: 1, memoryMb: 512, diskGb: 10, resourcePool: true }),
    releaseBuildSlot: async () => calls.push('release-build'),
    scheduleServiceResourceReconciliation: (_u, id) => reconciles.push(id),
    setStatus: async (_u, _id, status) => ({ status }),
    withUser: async (_u, task) => task(async (strings, ...values) => {
      const sql = strings.join('?'); writes.push({ sql, values });
      return sql.includes('count(*)') ? [{ count: 2 }] : [];
    }),
    coolify: {
      getDeployment: async uuid => { assert.equal(uuid, 'replacement-job'); return { status: jobStatus }; },
      getApplication: async () => ({}), applicationIsRunning: () => healthy,
      cancelDeployment: async () => calls.push('cancel'),
      moveApplication: async (_id, env) => { assert.equal(env, 'old-env'); calls.push('move-back'); },
      setApplicationResourceLimits: async () => calls.push('limits'),
      restartApplication: async () => { calls.push('restart'); return { deployment_uuid: 'rollback-job' }; },
    },
  });
  const result = await sync('user', current);
  assert.equal(result?.status ?? null, expected, name);
  assert.equal(calls.at(-1), 'unlock', name);
  const cleared = writes.some(x => x.sql.includes('resource_move_source_service_id=NULL'));
  assert.equal(cleared, expected === null, name);
  if (name === 'queued old healthy container' || name === 'finished but unhealthy' || name === 'finished but no host proof') assert.equal(calls.join(','), 'unlock', name);
  if (name === 'failed replacement rolls back') {
    assert.equal(calls.slice(0, 3).join(','), 'move-back,limits,restart');
    assert.ok(writes.some(x => x.sql.includes('resource_move_rolling_back=TRUE')));
  }
  if (name === 'expired queued job cancels first') assert.equal(calls.join(','), 'cancel,unlock');
  console.log('✓ service move: ' + name);
}

const providerSource = readFileSync(new URL('./coolify.js', import.meta.url), 'utf8');
const restartSource = providerSource.match(/export (async function restartApplication[\s\S]*?)\n\nexport const resourcePath/)[1];
for (const buildPack of ['nixpacks', 'dockercompose']) {
  const calls = [];
  const restart = runInNewContext(`(${restartSource})`, {
    getApplication: async () => ({ build_pack: buildPack }),
    composeGate: async () => {},
    request: async (path, options) => {
      calls.push({ path, options });
      return buildPack === 'dockercompose'
        ? { deployments: [{ resource_uuid: 'app', deployment_uuid: 'compose-job' }] }
        : { deployment_uuid: 'restart-job' };
    },
  });
  const result = await restart('app');
  assert.equal(calls[0].path, buildPack === 'dockercompose' ? '/deploy' : '/applications/app/restart');
  assert.equal(result.deployment_uuid, buildPack === 'dockercompose' ? 'compose-job' : 'restart-job');
}
console.log('✓ Compose restarts regenerate all services through the Compose buildpack');

// Coolify 4.7.x returns only environment_id; the source environment uuid is resolved from the project.
const resolveSource = providerSource.match(/export (async function resolveApplicationEnvironmentUuid[\s\S]*?)\n}\n/)[1] + '\n}';
const projectRequests = [];
const resolveEnvironmentUuid = runInNewContext(`(${resolveSource})`, {
  request: async (path) => { projectRequests.push(path); return { environments: [{ id: 131, uuid: 'other-env' }, { id: 132, uuid: 'fake00000000000000000003', name: 'production' }] }; },
});
assert.equal(await resolveEnvironmentUuid({ environment: { uuid: 'nested-env' }, environment_id: 132 }, 'project'), 'nested-env');
assert.equal(projectRequests.length, 0);
assert.equal(await resolveEnvironmentUuid({ environment_id: 132 }, 'project'), 'fake00000000000000000003');
assert.deepEqual(projectRequests, ['/projects/project']);
assert.equal(await resolveEnvironmentUuid({ environment_id: 999 }, 'project'), null);
assert.equal(await resolveEnvironmentUuid({}, 'project'), null);
console.log('✓ service move: source environment uuid resolves from nested environment or environment_id');

// Different project/service owners: execute the real orchestrator, no provider calls on denial.
const moveSource=source.match(/export (async function moveDeployment[\s\S]*?)\nasync function setStatus/)[1];
for(const [allowed,shape,serviceServer='srv-1',toFree=false] of [[true,'nested'],[true,'environment_id'],[false,'nested'],[true,'nested','srv-2'],[true,'nested','srv-1',true]]){
 const target='11111111-1111-4111-8111-111111111111',calls=[];let moved=false;
 const dep={id:'project',service_id:'source',status:'LIVE',coolify_app_uuid:'app'};let storedSource=null;
 const service=id=>({id,coolify_project_uuid:'source-project',user_id:id===target?'company':'owner',plan_kind:'CONTAINER',plan_id:id===target&&toFree?'container-free':'container-starter',status:'ACTIVE'});
 class E extends Error{constructor(code){super(code);this.code=code}}
 const move=runInNewContext(`(${moveSource})`,{isEngine:()=>false,UUID:/^[a-f0-9-]{36}$/,DeployError:E,console,FREE_PLAN_ID:'container-free',
 assertNoPaidFeaturesForFreeMove:async()=>{assert.ok(toFree);throw new E('MOVE_TO_FREE_PAID_FEATURES')},
 managedLifecycleResources:async()=>[],snapshotLinkedResourceMoves:async()=>[],moveLinkedResources:async()=>{},
 authenticatedResourceActor:()=> 'actor',findDeployment:async()=>({...dep,service_id:moved?target:'source'}),
 findService:async(user,id)=>user==='owner'&&id===target&&!allowed?null:service(id),serviceResourcePoolMutationsBlocked:()=>false,
 acquireServiceMutationLocks:async()=>({serviceIds:[],token:'lock'}),releaseServiceMutationLocks:async()=>calls.push('unlock'),acquireBuildSlot:async()=>{},releaseBuildSlot:async()=>{},
 reserveCapacity:async(user)=>{assert.equal(user,'company');calls.push('reserve');return{id:'reservation',effectiveCount:2}},
 applyServiceResourceShare:async(user)=>{assert.equal(user,'company');return{cpus:1,memoryMb:1024,diskGb:10,resourcePool:true}},
 ensureProject:async(user)=>{assert.equal(user,'company');return{projectUuid:'company-project',serverUuid:'srv-1'}},consumeCapacity:async()=>calls.push('consume'),
 withUser:async(user,fn)=>{assert.equal(user,'owner');return fn(async(strings,...values)=>{const q=strings.join('?');assert.ok(!/SET\s+user_id/i.test(q));if(q.includes('SET service_id')){moved=true;storedSource=values}return[]})},
 releaseCapacity:async(user)=>assert.equal(user,'company'),reconcileServiceResources:async()=>{},setStatus:async()=>{},
 coolify:{serviceServerUuid:()=>serviceServer,getApplication:async()=>shape==='nested'?{environment:{uuid:'old'}}:{environment_id:132},resolveApplicationEnvironmentUuid:resolveEnvironmentUuid,ensureProjectEnvironment:async()=>({uuid:'new'}),moveApplication:async()=>calls.push('provider'),setApplicationResourceLimits:async()=>{},restartApplication:async()=>({deployment_uuid:'replacement'})}});
 if(toFree){await assert.rejects(move('owner','project',target),{code:'MOVE_TO_FREE_PAID_FEATURES'});assert.equal(moved,false);assert.deepEqual(calls,[]);console.log('✓ move to the free plan refused while paid features are on');continue}
 if(serviceServer!=='srv-1'){await assert.rejects(move('owner','project',target),{code:'CROSS_SERVER_MOVE_UNSUPPORTED'});assert.equal(moved,false);assert.ok(!calls.includes('provider'));console.log('✓ cross-server move refused before any provider change');continue}
 if(allowed){await move('owner','project',target);assert.equal(moved,true);assert.ok(storedSource.includes(shape==='nested'?'old':'fake00000000000000000003'));assert.deepEqual(calls,['reserve','consume','provider','unlock'])}
 else{await assert.rejects(move('owner','project',target),{code:'TARGET_SERVICE_SHARING_REQUIRED'});assert.deepEqual(calls,[])}
 console.log('✓ shared move: '+(allowed?'company capacity; source owner preserved ('+shape+' payload)':'denied before any provider change'));
}
