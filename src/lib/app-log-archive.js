// Kalıcı uygulama logları: gün listesi ve gün içeriği (docs/ops/app-logs.md).
// Uygulama uuid'si ve motor iş yükü adı YALNIZ dağıtım satırından gelir; satırın oluşturulmasından önceki loglar verilmez.
// shortcut: uuid değiştiren (kaynak göçü) projede eski uuid'nin logları listelenmez; satır geçmişi tutmuyor.
import {brokerRequest,WorkspaceError} from './broker-client.js';
import {redactLogLineKeepingColors} from './build-log-sanitizer.js';

const DAY=/^\d{4}-\d\d-\d\d$/;
const CURSOR=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}:\d{1,6}:\d{1,12}$/;
const validDay=(value)=>{if(typeof value!=='string'||!DAY.test(value))return false;const date=new Date(`${value}T00:00:00Z`);return !Number.isNaN(date.getTime())&&date.toISOString().startsWith(value);};
const commitOf=(image)=>/:([0-9a-f]{7,40})$/.exec(String(image||''))?.[1]??null;

export function registerLogArchiveRoutes(router,{guards,findDeployment,resourceUserId,request=brokerRequest}) {
  const handle=(run)=>async(req,res)=>{
    try {
      const deployment=await findDeployment(resourceUserId(req),req.params.id);
      if(!deployment)return res.status(404).json({status:'Deployment not found',code:'DEPLOYMENT_NOT_FOUND'});
      const keys=[deployment.coolify_app_uuid,deployment.engine_workload_id].filter(Boolean);
      const target=keys.length>0&&{app:keys[0],...(keys[1]&&{engine:keys[1]}),since:new Date(deployment.created_at).toISOString()};
      await run(req,res,target);
    } catch(error) {
      if(error instanceof WorkspaceError)return res.status(error.status).json({status:'Log archive unavailable',code:error.code});
      console.error('[log-archive]',error?.name,error?.code??'');
      res.status(503).json({status:'Log archive unavailable',code:'LOG_ARCHIVE_UNAVAILABLE'});
    }
  };
  const invalid=(res)=>res.status(400).json({status:'Invalid request',code:'LOG_ARCHIVE_INPUT_INVALID'});

  router.get('/deployments/:id/log-archive',...guards,handle(async(req,res,target)=>{
    const {before}=req.query;
    if(before!==undefined&&!validDay(before))return invalid(res);
    if(!target)return res.json({status:'ok',days:[],before:null});
    const result=await request('/app-logs',{action:'days',...target,before},90_000);
    res.json({status:'ok',before:result.before,days:result.days.map(({day,containers})=>({
      day,containers:containers.map(({name,image,first,last})=>({name,commit:commitOf(image),first,last})),
    }))});
  }));

  router.get('/deployments/:id/log-archive/:day',...guards,handle(async(req,res,target)=>{
    const {day}=req.params,{cursor}=req.query;
    if(!validDay(day)||(cursor!==undefined&&(typeof cursor!=='string'||!CURSOR.test(cursor))))return invalid(res);
    if(!target)return res.json({status:'ok',day,lines:[],cursor:null});
    const result=await request('/app-logs',{action:'read',...target,day,cursor},90_000);
    res.json({status:'ok',day,cursor:result.cursor,lines:result.lines.map((line)=>({...line,text:redactLogLineKeepingColors(line.text)}))});
  }));
}
