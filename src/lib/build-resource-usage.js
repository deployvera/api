import{containerSamples}from'./resource-usage.js';import{SENTINEL_STALE_MS}from'./sentinel-metrics.js';
const iso=value=>{const n=Date.parse(String(value??'').replace(' ','T'));return Number.isFinite(n)?new Date(n).toISOString():null};
export function buildHelperResourceReport(data,build,now=Date.now()){
 const cores=Number(data.system?.info?.t);const cpuCount=Number.isFinite(cores)&&cores>0?cores:null;
 const start=Date.parse(build.startedAt??''),finish=Date.parse(build.finishedAt??'');
 const samples=[...(data.history??[]),...(data.latest?[data.latest]:[])].flatMap(record=>{
  const at=iso(record.created),time=Date.parse(at??'');if(!at||(Number.isFinite(start)&&time<start-60000)||(Number.isFinite(finish)&&time>finish+60000))return[];
  const matched=containerSamples(record).find(row=>row.name===build.id);if(!matched)return[];
  return[{at,cpuVcpu:cpuCount===null?null:matched.cpuPercent*cpuCount/100,memoryMb:matched.memoryMb}];
 }).filter((point,index,all)=>all.findIndex(p=>p.at===point.at)===index).sort((a,b)=>a.at.localeCompare(b.at));
 const latest=samples.at(-1),running=['in_progress','running','building'].includes(build.status);
 return{scope:'BUILD_HELPER_ONLY',buildId:build.id,status:build.status,sampledAt:latest?.at??null,intervalSeconds:60,
  current:running&&latest&&now-Date.parse(latest.at)<SENTINEL_STALE_MS?latest:null,
  peakMemoryMb:samples.length?Math.max(...samples.map(s=>s.memoryMb)):null,
  peakCpuVcpu:samples.some(p=>p.cpuVcpu!==null)?Math.max(...samples.map(p=>p.cpuVcpu??0)):null,samples};
}
export function makeBuildResourceUsage({getBuild,loadUsage}){return async(userId,deploymentId,buildId)=>{
 // getBuild proves this build belongs to the authorized deployment before reading telemetry.
 const build=await getBuild(userId,deploymentId,buildId);
 if(build.status==='queued')return buildHelperResourceReport({history:[]},build);
 // Yalnız bu yapının konteyneri okunur (tam ad); pencere yapının başlangıç/bitişine göre daraltılır.
 const from=Date.parse(build.startedAt??''),to=Date.parse(build.finishedAt??'');
 return buildHelperResourceReport(await loadUsage('1h',{containerName:build.id,from:Number.isFinite(from)?new Date(from-60000).toISOString():undefined,to:Number.isFinite(to)?new Date(to+60000).toISOString():undefined}),build);
}}
