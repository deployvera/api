import sql from '../config/db.js';
import {withUser} from './db-context.js';
import { loadAdminUsage, loadCustomerUsage, SENTINEL_STALE_MS } from './sentinel-metrics.js';
import { listApplicationNames } from './coolify.js';
let applicationNamesCache = null;
let lastApplicationNames = [];
// Adlar yalnız eşleşmeyen kapsayıcılara etiket; Coolify yavaşken raporu bekletmemek için önceki liste anında döner.
async function applicationNames() {
  if (!applicationNamesCache || Date.now()-applicationNamesCache.at > 300_000) {
    applicationNamesCache = {at:Date.now(),promise:listApplicationNames().then(names=>(lastApplicationNames=names)).catch(()=>lastApplicationNames)};
  }
  return lastApplicationNames.length ? lastApplicationNames : applicationNamesCache.promise;
}

const numeric = value => value!==null && value!=="" && ["number","string"].includes(typeof value) && Number.isFinite(Number(value)) && Number(value)>=0 ? Number(value) : null;
const time = created => {const at=Date.parse(String(created||'').replace(' ','T'));return Number.isFinite(at)?new Date(at).toISOString():null;};
function stats(value) { if (typeof value==='string') {try{return JSON.parse(value);}catch{return null;}} return value; }
export function containerSamples(record) {
  const raw=stats(record?.stats);if(!Array.isArray(raw)||raw.length>5000)return [];
  return raw.flatMap(row=>{
    const name=String(row?.n||'').replace(/^\//,'');const cpu=numeric(row?.c),memory=numeric(row?.m);
    // Sentinel örnekleyicisi konteyner CPU'sunu tüm makineye göre (0-100) normalleştirerek yazar (sampler: cpu / host_cpus).
    if (!name || name.length>300 || cpu===null || cpu>100 || memory===null || memory>4_194_304)return [];
    return [{name,cpuPercent:cpu,memoryMb:memory}];
  });
}
export function matchesResource(name, row) {
  return [...new Set([row.provider_uuid,...(row.provider_aliases||[])])].filter(uuid=>typeof uuid==='string' && /^[a-z0-9_-]{6,100}$/i.test(uuid))
    .some(uuid=>name===uuid || name.startsWith(`${uuid}-`) || name.endsWith(`-${uuid}`) || name.includes(`-${uuid}-`));
}
const average = (points,key) => {const values=points.map(p=>p[key]).filter(v=>v!==null);return values.length?values.reduce((s,v)=>s+v,0)/values.length:null;};
const peak = (points,key) => {const values=points.map(p=>p[key]).filter(v=>v!==null);return values.length?Math.max(...values):null;};
function hostPoint(record) {
  const value=stats(record?.stats)||{};
  return {at:time(record?.created),cpuPercent:numeric(value.cpu),memoryMb:numeric(value.mu)===null?null:Number(value.mu)*1024,
    totalMemoryMb:numeric(value.m)===null?null:Number(value.m)*1024,swapUsedMb:numeric(value.su)===null?null:Number(value.su)*1024,load:Array.isArray(value.la)?value.la.map(numeric):[]};
}
/**
 * Her kaydın örneklerini bir kez çözer, her kapsayıcı adını kaynaklarla bir kez eşler ve kayıt başına tüm kaynakların
 * noktalarını tek geçişte toplar. Eski yol her kaynak × kayıt için JSON'u yeniden çözüyordu; canlıda 7-8 sn olay döngüsünü kilitliyordu.
 */
function resourcePointsByRecord(records, inventory) {
  const matchCache=new Map();
  const matchesFor=name=>{
    let indexes=matchCache.get(name);
    if(!indexes){indexes=[];inventory.forEach((row,index)=>{if(matchesResource(name,row))indexes.push(index);});matchCache.set(name,indexes);}
    return indexes;
  };
  return records.map(record=>{
    const cpu=new Array(inventory.length).fill(0),memory=new Array(inventory.length).fill(0),hits=new Array(inventory.length).fill(0);
    for(const sample of containerSamples(record))for(const index of matchesFor(sample.name)){cpu[index]+=sample.cpuPercent;memory[index]+=sample.memoryMb;hits[index]++;}
    const at=time(record?.created);
    return inventory.map((_,index)=>({at,cpuPercent:hits[index]?cpu[index]:null,memoryMb:hits[index]?memory[index]:null}));
  });
}
export function buildResourceUsageReport(data, inventory) {
  const latestAt=time(data.latest?.created);
  const latestSamples=containerSamples(data.latest);
  const historyPoints=resourcePointsByRecord(data.history,inventory);
  const [latestPoints]=resourcePointsByRecord([data.latest],inventory);
  const resources=inventory.map((row,index)=>{
    const timeline=historyPoints.map(points=>points[index]);
    return { ...row,current:latestPoints[index],averageCpuPercent:average(timeline,'cpuPercent'),averageMemoryMb:average(timeline,'memoryMb'),peakCpuPercent:peak(timeline,'cpuPercent'),peakMemoryMb:peak(timeline,'memoryMb'),samples:timeline.filter(p=>p.cpuPercent!==null).length,timeline };
  });
  const userIds=[...new Set(resources.map(row=>row.user_id))];
  const customers=userIds.map(id=>{
    const ownedIndexes=[];resources.forEach((row,index)=>{if(row.user_id===id)ownedIndexes.push(index);});
    const owned=ownedIndexes.map(index=>resources[index]);
    const timeline=data.history.map((record,recordIndex)=>{const points=ownedIndexes.map(index=>historyPoints[recordIndex][index]);return {at:time(record.created),cpuPercent:points.some(p=>p.cpuPercent!==null)?points.reduce((s,p)=>s+(p.cpuPercent||0),0):null,memoryMb:points.some(p=>p.memoryMb!==null)?points.reduce((s,p)=>s+(p.memoryMb||0),0):null};});
    return {id,email:owned[0]?.user_email,resourceCount:owned.length,currentCpuPercent:owned.some(r=>r.current.cpuPercent!==null)?owned.reduce((s,r)=>s+(r.current.cpuPercent||0),0):null,currentMemoryMb:owned.some(r=>r.current.memoryMb!==null)?owned.reduce((s,r)=>s+(r.current.memoryMb||0),0):null,averageCpuPercent:average(timeline,'cpuPercent'),averageMemoryMb:average(timeline,'memoryMb'),peakMemoryMb:peak(timeline,'memoryMb'),timeline};
  });
  const unmapped=latestSamples.filter(sample=>!inventory.some(row=>matchesResource(sample.name,row))).map(sample=>({...sample,label:data.applicationNames?.find(app=>matchesResource(sample.name,{provider_uuid:app.uuid}))?.name||sample.name})).sort((a,b)=>b.cpuPercent-a.cpuPercent);
  return {range:data.range,intervalMinutes:data.intervalMinutes,latestAt,stale:!latestAt||Date.now()-Date.parse(latestAt)>SENTINEL_STALE_MS,
    source:'SENTINEL',systemName:String(data.system?.name||'DeployVera'),cpuCount:Number(data.system?.info?.t)||null,
    host:hostPoint(data.latestHost),hostTimeline:data.hostHistory.map(hostPoint),
    resources:resources.sort((a,b)=>(b.current.memoryMb||0)-(a.current.memoryMb||0)),customers:customers.sort((a,b)=>(b.currentMemoryMb||0)-(a.currentMemoryMb||0)),unmapped,
    recordedContainerCpuPercent:latestSamples.reduce((s,r)=>s+r.cpuPercent,0),recordedContainerMemoryMb:latestSamples.reduce((s,r)=>s+r.memoryMb,0)};
}
export async function resourceUsageReport(adminId,range='24h') {
  const inventory=await sql`SELECT * FROM admin_resource_inventory(${adminId}::uuid)`;
  const [data,names]=await Promise.all([loadAdminUsage(adminId,range),applicationNames()]);
  return buildResourceUsageReport({...data,applicationNames:names},inventory);
}

// Customer reports are built from their own RLS inventory and never expose host/other-tenant data.
export function buildCustomerResourceReport(data, inventory, services, userId, sharedServiceIds=[]) {
  const shared=new Set(sharedServiceIds);
  const owned=inventory.filter(row=>row.user_id===userId||shared.has(row.service_id));
  const report=buildResourceUsageReport(data,owned);
  return {
    range:report.range,intervalMinutes:report.intervalMinutes,latestAt:report.latestAt,stale:report.stale,cpuCount:report.cpuCount,
    services:services.filter(s=>s.user_id===userId||shared.has(s.id)).map(s=>({id:s.id,label:s.label,cpuLimit:numeric(s.cpu_limit),memoryLimitMb:numeric(s.memory_mb),status:s.status})),
    resources:report.resources.map(r=>({id:r.resource_id,serviceId:r.service_id,name:r.name,kind:r.resource_kind,status:r.status,current:r.current,timeline:r.timeline,averageCpuPercent:r.averageCpuPercent,averageMemoryMb:r.averageMemoryMb,peakCpuPercent:r.peakCpuPercent,peakMemoryMb:r.peakMemoryMb})),
  };
}
export async function customerResourceUsage(userId,range='24h') {
  const [{inventory,services,sharedIds},data]=await Promise.all([withUser(userId,async tx=>{
    const services=await tx`SELECT s.id,s.user_id,s.label,s.cpu_limit,s.memory_mb,s.status FROM services s JOIN plans p ON p.id=s.plan_id WHERE p.kind='CONTAINER' AND s.status<>'TERMINATED'`;
    const inventory=await tx`
      SELECT d.id AS resource_id,d.service_id,d.user_id,d.name,d.status,coalesce(d.coolify_resource_kind,'APPLICATION')::text AS resource_kind,
      d.coolify_app_uuid::text AS provider_uuid,array_append(ARRAY(SELECT m.candidate_app_uuid FROM deployment_source_migrations m WHERE m.deployment_id=d.id AND m.user_id=${userId}),d.engine_workload_id::text) AS provider_aliases
      FROM deployments d JOIN services s ON s.id=d.service_id
      WHERE d.coolify_app_uuid IS NOT NULL
      UNION ALL
      SELECT md.id,md.service_id,md.user_id,md.name,md.status,md.engine::text,md.coolify_uuid::text,ARRAY[md.coolify_uuid]
      FROM managed_databases md JOIN services s ON s.id=md.service_id
      WHERE md.coolify_uuid IS NOT NULL`;
    const sharedIds=(await tx`SELECT service_id FROM service_collaborators WHERE user_id=${userId}`).map(row=>row.service_id);
    return {inventory,services,sharedIds};
  }),loadCustomerUsage(userId,range)]);
  return buildCustomerResourceReport(data,inventory,services,userId,sharedIds);
}
