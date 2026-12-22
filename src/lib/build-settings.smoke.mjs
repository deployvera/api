import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DEFAULT_BASE_DIRECTORY, DEFAULT_DOCKERFILE_LOCATION, normalizeSourceLocation, SourceLocationError } from './source-location.js';
const source=fs.readFileSync(new URL('./deployments.js',import.meta.url),'utf8');
class DeployError extends Error {constructor(code,message){super(message);this.code=code;}}
const creationSource = source.slice(source.indexOf('export function normalizeCreationBuildPack'), source.indexOf('\nasync function internalGiteaAllowed')).replace('export ', '');
const creation = runInNewContext(creationSource + '\nnormalizeCreationBuildPack', { DeployError, BUILD_PACKS: new Set(['nixpacks','railpack','static','dockerfile']) });
assert.equal(creation(undefined), 'railpack');
assert.equal(creation('nixpacks'), 'railpack', 'Nixpacks isteği Railpack olur');
assert.equal(creation('nixpacks', { php: true }), 'nixpacks', 'PHP sürümü istisnası');
assert.equal(creation(undefined, { php: true }), 'nixpacks');
for (const pack of ['dockerfile','railpack','static']) assert.equal(creation(pack), pack);
for (const pack of ['dockercompose', 'unknown', '', null, {}]) assert.throws(() => creation(pack), { code: 'BUILD_SETTINGS_UNSUPPORTED' });
const packConsts=source.slice(source.indexOf('const AUTO_BUILD_PACKS'),source.indexOf('const versionEnvKey'))+source.slice(source.indexOf('const versionEnvKey'),source.indexOf('\n',source.indexOf('const versionEnvKey')));
const normalizers=source.slice(source.indexOf('export function normalizePublishDirectory'),source.indexOf('const SERVICE_MUTATION_LOCK_TTL_SECONDS')).replaceAll('export ','');
const section=source.slice(source.indexOf('function settingsFromProvider'),source.indexOf('/** Stop the old public container')).replaceAll('export ','');
const sourceEnv={SOURCE_LOCATION_ENABLED:'true'};
const packHelpers=runInNewContext('const STATIC_BUILD_PACKS=new Set(["nixpacks","railpack"]);'+packConsts+';({AUTO_BUILD_PACKS,VERSION_ENV_KEYS,versionEnvKey})');
const baseContext={isEngine:()=>false,...packHelpers,DeployError,normalizeSourceLocation,SourceLocationError,DEFAULT_BASE_DIRECTORY,DEFAULT_DOCKERFILE_LOCATION,process:{env:sourceEnv},BUILD_PACKS:new Set(['nixpacks','railpack','static','dockerfile']),STATIC_BUILD_PACKS:new Set(['nixpacks','railpack'])};
const normalize=runInNewContext(normalizers+'\n'+section+'\nnormalizeBuildSettings',baseContext);
const input={isStatic:false,port:3000,nodeVersion:'22',phpVersion:'auto',pythonVersion:'3.12',installCommand:'npm ci',buildCommand:'npm run build',startCommand:'npm run start'};
assert.equal(normalize(input,'railpack').nodeVersion,'22');
assert.equal(normalize(input,'railpack').pythonVersion,'3.12');
assert.equal(normalize(input,'railpack').installCommand,'npm ci');
assert.throws(()=>normalize({...input,phpVersion:'8.4'},'railpack'),{code:'BUILD_SETTINGS_UNSUPPORTED'},'RAILPACK_PHP_VERSION is not documented');
assert.equal(normalize({...input,phpVersion:'keep'},'railpack').phpVersion,'keep');
assert.throws(()=>normalize(input,'dockerfile'),{code:'BUILD_SETTINGS_UNSUPPORTED'});
assert.equal(normalize({...input,buildPack:'nixpacks'},'dockerfile').buildPack,'railpack','Dockerfile → Nixpacks isteği Railpack olur');
assert.equal(normalize({...input,buildPack:'nixpacks'},'nixpacks').buildPack,'nixpacks','mevcut Nixpacks projesi korunur');
assert.equal(normalize(input,'nixpacks').nodeVersion,'22');
assert.equal(normalize(input,'nixpacks').pythonVersion,'3.12');
assert.equal(normalize({...input,isStatic:true,publishDirectory:'/dist'},'nixpacks').port,80);
assert.equal(normalize({...input,nodeVersion:'keep'},'nixpacks').nodeVersion,'keep');
for(const change of [{port:3.5},{port:0},{port:65536},{isStatic:'true'},{nodeVersion:'22;env'},{phpVersion:'8.1'},{pythonVersion:'3.12;env'},{startCommand:'npm start\nwhoami'},{installCommand:[]},{isStatic:true,publishDirectory:'/../private'},{isStatic:true,phpVersion:'8.4'}]) assert.throws(()=>normalize({...input,...change},'nixpacks'));
// Monorepo support: base directory and Dockerfile path are normalised, optional and validated.
const monoInput={...input,nodeVersion:'auto',phpVersion:'auto',pythonVersion:'auto'};
assert.equal('baseDirectory' in normalize(monoInput,'nixpacks'),false,'omitted fields stay omitted so old clients never reset them');
assert.equal(normalize({...monoInput,baseDirectory:'apps/api/'},'nixpacks').baseDirectory,'/apps/api');
const monoDocker=normalize({...monoInput,baseDirectory:'services/web',dockerfileLocation:'docker/Dockerfile.prod'},'dockerfile');
assert.equal(monoDocker.baseDirectory,'/services/web');assert.equal(monoDocker.dockerfileLocation,'/docker/Dockerfile.prod');
assert.throws(()=>normalize({...monoInput,baseDirectory:'../secrets'},'nixpacks'),{code:'BASE_DIRECTORY_INVALID'});
assert.throws(()=>normalize({...monoInput,baseDirectory:'a;whoami'},'dockerfile'),{code:'BASE_DIRECTORY_INVALID'});
assert.throws(()=>normalize({...monoInput,dockerfileLocation:'docker/Dockerfile'},'nixpacks'),{code:'DOCKERFILE_LOCATION_UNSUPPORTED'});
assert.throws(()=>normalize({...monoInput,dockerfileLocation:'/'},'dockerfile'),{code:'DOCKERFILE_LOCATION_INVALID'});
// Safe by default: non-default locations need SOURCE_LOCATION_ENABLED=true (symlinked directories are unverified on the build host).
const helpers=runInNewContext(normalizers+'\n'+section+'\n({withoutUnchangedSourceLocation})',baseContext);
sourceEnv.SOURCE_LOCATION_ENABLED='false';
assert.throws(()=>normalize({...monoInput,baseDirectory:'apps/api'},'nixpacks'),{code:'SOURCE_LOCATION_DISABLED'});
assert.throws(()=>normalize({...monoInput,dockerfileLocation:'docker/Dockerfile'},'dockerfile'),{code:'SOURCE_LOCATION_DISABLED'});
assert.equal(normalize({...monoInput,baseDirectory:'/',dockerfileLocation:'/Dockerfile'},'dockerfile').baseDirectory,'/','defaults stay allowed so the panel can echo them back');
assert.throws(()=>normalize({...monoInput,baseDirectory:'../x'},'nixpacks'),{code:'BASE_DIRECTORY_INVALID'},'invalid paths are still reported as invalid');
delete sourceEnv.SOURCE_LOCATION_ENABLED;
assert.throws(()=>normalize({...monoInput,baseDirectory:'apps/api'},'nixpacks'),{code:'SOURCE_LOCATION_DISABLED'},'unset means disabled');
sourceEnv.SOURCE_LOCATION_ENABLED='true';
assert.equal(normalize({...monoInput,baseDirectory:'apps/api'},'nixpacks').baseDirectory,'/apps/api');
// Unrelated edits never fail on a location the provider already holds (for example one set in the Coolify dashboard).
const before={baseDirectory:'/.legacy dir',dockerfileLocation:'/docker/Dockerfile.old',port:3000};
const echoed=helpers.withoutUnchangedSourceLocation({...monoInput,port:4000,baseDirectory:'/.legacy dir',dockerfileLocation:'/docker/Dockerfile.old'},before);
assert.equal('baseDirectory' in echoed,false);assert.equal('dockerfileLocation' in echoed,false);assert.equal(echoed.port,4000);
const changed=helpers.withoutUnchangedSourceLocation({...monoInput,baseDirectory:'apps/new',dockerfileLocation:'/docker/Dockerfile.old'},before);
assert.equal(changed.baseDirectory,'apps/new');assert.equal('dockerfileLocation' in changed,false);
const original={...monoInput,baseDirectory:'/.legacy dir'};helpers.withoutUnchangedSourceLocation(original,before);assert.equal(original.baseDirectory,'/.legacy dir','input is never mutated');
for(const value of [null,undefined,'x',[1]])assert.equal(helpers.withoutUnchangedSourceLocation(value,before),value);
assert.throws(()=>normalize(input,'dockerfile'));
// Plain-HTML repos: the repository root must never become the Nginx web root.
const publishDirectory=runInNewContext(normalizers+'\nnormalizePublishDirectory',baseContext);
assert.equal(publishDirectory(undefined),'/dist');
assert.equal(publishDirectory('public'),'/public');
assert.equal(publishDirectory('/public/'),'/public','trailing slash names the same folder');
assert.equal(publishDirectory('/.output/public'),'/.output/public','dot-prefixed build folders stay valid');
for(const root of ['/','//','.','/.','./','/./','/public/.','/public/./site','/..','/a/../b','/public dir','/public;rm']) assert.throws(()=>publishDirectory(root),{code:'PUBLISH_DIRECTORY_INVALID'},`must reject ${root}`);
assert.match((()=>{try{publishDirectory('/');}catch(error){return error.message;}})(),/\/public/,'error must point plain-HTML users at /public');
// Herkese açık depoda kök serbest (içerik zaten herkese açık, depo çoğu zaman kullanıcının değil); özel depoda yasak kalır.
for(const root of ['/','//','.','/.','./','/./']) assert.equal(publishDirectory(root,{allowRoot:true}),'/',`public repo root: ${root}`);
assert.equal(publishDirectory('/public/',{allowRoot:true}),'/public');
for(const bad of ['/..','/a/../b','/public dir','/public;rm','/public/.']) assert.throws(()=>publishDirectory(bad,{allowRoot:true}),{code:'PUBLISH_DIRECTORY_INVALID'},`allowRoot must not loosen: ${bad}`);
const dockerSettings = normalize({...input,nodeVersion:'auto',phpVersion:'auto',pythonVersion:'auto'},'dockerfile');
assert.equal(dockerSettings.buildPack,'dockerfile', 'Dockerfile must never fall back to Nixpacks');
assert.throws(()=>normalize(input,'dockercompose'), {code:'BUILD_SETTINGS_UNSUPPORTED'}, 'generic form must not overwrite Compose');
const readSettings = runInNewContext(normalizers+'\n'+section+'\ngetDeploymentBuildSettings', {
 ...baseContext,
 findDeployment: async()=>({coolify_app_uuid:'provider'}),
 coolify: {
  getApplication:async()=>({build_pack:'dockercompose',docker_compose_location:'/docker-compose.yml'}),
  listEnvs:async()=>[],
  applicationBuildSettings:a=>({buildPack:a.build_pack}),
 },
});
const composeSettings = await readSettings('owner','app');
assert.equal(composeSettings.buildPack,'dockercompose');
assert.equal(composeSettings.composeFile,'/docker-compose.yml');
assert.throws(()=>normalize(null,'nixpacks'));
async function scenario({wrongOwner=false,activeBuild=false,failVersion=false}={}){
 let port=3000;const calls=[];
 let app={build_pack:'nixpacks',ports_exposes:'3000',is_static:false,is_spa:false,publish_directory:'/dist',fqdn:'https://app.example',install_command:'',build_command:'',start_command:'',settings:{is_auto_deploy_enabled:true}};
 let envs=[{key:'NIXPACKS_NODE_VERSION',value:'20',uuid:'node-env'},{key:'NIXPACKS_PHP_VERSION',value:'8.2',uuid:'php-env'},{key:'SECRET',value:'do-not-touch',uuid:'secret-env'}];
 const original=JSON.parse(JSON.stringify(app));
 const coolify={applicationBuildSettings:a=>({buildPack:a.build_pack,port:Number(a.ports_exposes),isStatic:a.is_static,isSpa:a.is_spa,publishDirectory:a.publish_directory}),getApplication:async()=>({...app}),listEnvs:async()=>envs.map(e=>({...e})),setApplicationAutoDeploy:async(uuid,value)=>calls.push('auto:'+value),listApplicationDeployments:async()=>activeBuild?[{status:'in_progress'}]:[],
 setApplicationBuildSettings:async(uuid,s,domains)=>{calls.push('settings');app={...app,ports_exposes:String(s.port),is_static:s.isStatic,is_spa:s.isStatic,publish_directory:s.publishDirectory,install_command:s.installCommand,build_command:s.buildCommand,start_command:s.startCommand,fqdn:domains};},
 setEnv:async(uuid,key,value)=>{calls.push('env:'+key);if(failVersion && value==='22')throw new Error('provider write failed');const i=envs.findIndex(e=>e.key===key);if(i>=0)envs[i]={...envs[i],value};else envs.push({key,value,uuid:key});},deleteEnv:async(uuid,id)=>{calls.push('delete:'+id);envs=envs.filter(e=>e.uuid!==id)}};
 const ctx={...baseContext,coolify,console,Promise,findDeployment:async()=>wrongOwner?null:{id:'app',service_id:'service',coolify_app_uuid:'provider',status:'LIVE'},assertServiceOperable:()=>{},acquireServiceMutationLocks:async()=>({serviceIds:['service'],token:'lock'}),releaseServiceMutationLocks:async()=>calls.push('unlock'),acquireBuildSlot:async()=>{},releaseBuildSlot:async()=>calls.push('release'),findSourceMigration:async()=>null,sourceMigrationOpenStates:[],withUser:async(user,fn)=>fn((strings,...values)=>{port=values[0]})};
 const fn=runInNewContext(normalizers+'\n'+section+'\nupdateDeploymentBuildSettings',ctx);
 try{await fn('owner','app',{...input,port:4000,custom_docker_run_options:'--privileged'});return {port,app,envs,calls,original};}catch(error){return {port,app,envs,calls,error,original};}
}
let r=await scenario();assert.equal(r.port,4000);assert.equal(r.app.start_command,'npm run start');assert.equal(r.app.custom_docker_run_options,undefined);assert.equal(r.envs.find(e=>e.key==='SECRET').value,'do-not-touch');assert.ok(!r.envs.some(e=>e.key==='NIXPACKS_PHP_VERSION'));assert.equal(r.calls.at(-1),'unlock');
r=await scenario({wrongOwner:true});assert.equal(r.error.code,'DEPLOYMENT_NOT_FOUND');assert.deepEqual(r.calls,[]);
r=await scenario({activeBuild:true});assert.equal(r.error.code,'BUILD_IN_PROGRESS');assert.ok(!r.calls.includes('settings'));assert.ok(r.calls.includes('auto:true'));
r=await scenario({failVersion:true});assert.equal(r.port,3000);assert.equal(r.app.start_command,r.original.start_command);assert.equal(r.envs.find(e=>e.key==='NIXPACKS_NODE_VERSION').value,'20');assert.equal(r.envs.find(e=>e.key==='NIXPACKS_PHP_VERSION').value,'8.2');
console.log('✓ build settings validation, owner/build guards, ignored privileged fields, readback, automatic PHP pins and rollback');

// Build method switch: only automatic (Nixpacks/Railpack) <-> Dockerfile; omitted pack keeps the current one.
const switchInput={...monoInput,nodeVersion:'keep',phpVersion:'keep',pythonVersion:'keep'};
assert.equal(normalize(switchInput,'nixpacks').buildPack,'nixpacks');assert.equal(normalize(switchInput,'nixpacks').buildPackChanged,false);
const toDocker=normalize({...switchInput,buildPack:'dockerfile'},'nixpacks');assert.equal(toDocker.buildPack,'dockerfile');assert.equal(toDocker.buildPackChanged,true);
const toAuto=normalize({...switchInput,buildPack:'nixpacks'},'dockerfile');assert.equal(toAuto.buildPack,'railpack');assert.equal(toAuto.buildPackChanged,true);
assert.equal(normalize({...switchInput,buildPack:'railpack'},'nixpacks').buildPack,'railpack');
assert.throws(()=>normalize({...switchInput,buildPack:'dockerfile',isStatic:true,publishDirectory:'/dist'},'nixpacks'),{code:'STATIC_BUILD_PACK_INVALID'});
assert.throws(()=>normalize({...switchInput,buildPack:'dockerfile',nodeVersion:'22'},'nixpacks'),{code:'BUILD_SETTINGS_UNSUPPORTED'});
for(const pack of ['static','dockercompose','unknown','']) assert.throws(()=>normalize({...switchInput,buildPack:pack},'nixpacks'),{code:'BUILD_PACK_CHANGE_UNSUPPORTED'});
assert.throws(()=>normalize({...switchInput,buildPack:'nixpacks'},'static'),{code:'BUILD_PACK_CHANGE_UNSUPPORTED'});
assert.throws(()=>normalize({...switchInput,buildPack:'nixpacks'},'dockercompose'),{code:'BUILD_SETTINGS_UNSUPPORTED'});

// Railpack mapping: RAILPACK_* version envs, carried on Nixpacks -> Railpack switch.
async function railpackScenario({from='nixpacks',to='railpack',node='22',envs0}){
 const calls=[];let envs=envs0.map(e=>({...e}));
 let app={build_pack:from,ports_exposes:'3000',is_static:false,is_spa:false,publish_directory:'/dist',fqdn:'https://a.example',install_command:'',build_command:'',start_command:'',settings:{is_auto_deploy_enabled:false}};
 const coolify={applicationBuildSettings:a=>({buildPack:a.build_pack,port:Number(a.ports_exposes),isStatic:a.is_static,isSpa:a.is_spa,publishDirectory:a.publish_directory}),getApplication:async()=>({...app}),listEnvs:async()=>envs.map(e=>({...e})),setApplicationAutoDeploy:async()=>{},listApplicationDeployments:async()=>[],
 setApplicationBuildSettings:async(u,s)=>{app={...app,build_pack:s.buildPack,ports_exposes:String(s.port),install_command:s.installCommand,build_command:s.buildCommand,start_command:s.startCommand};},
 setEnv:async(u,key,value)=>{calls.push('set:'+key);const i=envs.findIndex(e=>e.key===key);if(i>=0)envs[i]={...envs[i],value};else envs.push({key,value,uuid:key});},deleteEnv:async(u,id)=>{calls.push('del:'+id);envs=envs.filter(e=>e.uuid!==id)}};
 const ctx={...baseContext,coolify,console,Promise,findDeployment:async()=>({id:'app',service_id:'s',coolify_app_uuid:'p',status:'LIVE'}),assertServiceOperable:()=>{},acquireServiceMutationLocks:async()=>({serviceIds:['s'],token:'l'}),releaseServiceMutationLocks:async()=>{},acquireBuildSlot:async()=>{},releaseBuildSlot:async()=>{},findSourceMigration:async()=>null,sourceMigrationOpenStates:[],withUser:async(u,fn)=>fn(()=>{}),withoutUnchangedSourceLocation:i=>i};
 const fn=runInNewContext(normalizers+'\n'+section+'\nupdateDeploymentBuildSettings',ctx);
 await fn('owner','app',{...input,buildPack:to,nodeVersion:node,phpVersion:'auto',pythonVersion:'auto'});
 return {envs,calls,app};
}
let rp=await railpackScenario({from:'railpack',to:'railpack',envs0:[]});
assert.equal(rp.envs.find(e=>e.key==='RAILPACK_NODE_VERSION').value,'22');assert.ok(!rp.envs.some(e=>e.key.startsWith('NIXPACKS_')));
rp=await railpackScenario({node:'keep',envs0:[{key:'NIXPACKS_NODE_VERSION',value:'20',uuid:'old'}]});
assert.equal(rp.envs.find(e=>e.key==='RAILPACK_NODE_VERSION').value,'20','keep carries the pinned version to the new name');assert.ok(!rp.envs.some(e=>e.key==='NIXPACKS_NODE_VERSION'));
rp=await railpackScenario({node:'22',envs0:[{key:'NIXPACKS_NODE_VERSION',value:'20',uuid:'old'}]});
assert.equal(rp.envs.find(e=>e.key==='RAILPACK_NODE_VERSION').value,'22');assert.ok(!rp.envs.some(e=>e.key==='NIXPACKS_NODE_VERSION'));
console.log('✓ railpack version env mapping and nixpacks->railpack carry-over');
