// Sunucudaki özel aracı servise (scripts/ops/workspace-broker) imzalı, karşılıklı TLS'li istek.
import crypto from 'node:crypto';
import https from 'node:https';

export class WorkspaceError extends Error {constructor(code,status=409){super(code);this.code=code;this.status=status;}}

export async function brokerRequest(path,body,timeoutMs=20_000) {
  const payload=JSON.stringify(body);
  const stamp=String(Math.floor(Date.now()/1000)),nonce=crypto.randomBytes(16).toString('hex');
  try {
    const signature=crypto.createHmac('sha256',process.env.WORKSPACE_BROKER_SECRET).update(`${stamp}\n${nonce}\n${crypto.createHash('sha256').update(payload).digest('hex')}`).digest('hex');
    const url=new URL(path,process.env.WORKSPACE_BROKER_URL);
    if(url.protocol!=="https:"||!process.env.WORKSPACE_BROKER_CA)throw new WorkspaceError('WORKSPACE_UNAVAILABLE',503);
    return await new Promise((resolve,reject)=>{
      const request=https.request(url,{method:'POST',ca:process.env.WORKSPACE_BROKER_CA,cert:process.env.WORKSPACE_BROKER_CLIENT_CERT,key:process.env.WORKSPACE_BROKER_CLIENT_KEY,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),'X-Workspace-Time':stamp,'X-Workspace-Nonce':nonce,'X-Workspace-Signature':signature}},response=>{
        let length=0;const chunks=[];
        response.on('data',chunk=>{length+=chunk.length;if(length>8*1024*1024){request.destroy();reject(new WorkspaceError('WORKSPACE_TOO_LARGE',413));}else chunks.push(chunk);});
        response.on('error',()=>reject(new WorkspaceError('WORKSPACE_UNAVAILABLE',503)));
        response.on('end',()=>{try{
          const result=JSON.parse(Buffer.concat(chunks).toString());
          if(response.statusCode<200||response.statusCode>=300)return reject(new WorkspaceError(/^(WORKSPACE|APPLOG)_[A-Z_]+$/.test(result.code||'')?result.code:'WORKSPACE_UNAVAILABLE',response.statusCode||503));
          resolve(result);
        }catch{reject(new WorkspaceError('WORKSPACE_UNAVAILABLE',503));}});
      });
      request.setTimeout(timeoutMs,()=>{request.destroy();reject(new WorkspaceError('WORKSPACE_TIMEOUT',504));});
      request.on('error',()=>reject(new WorkspaceError('WORKSPACE_UNAVAILABLE',503)));request.end(payload);
    });
  }catch(error){throw error instanceof WorkspaceError?error:new WorkspaceError('WORKSPACE_UNAVAILABLE',503);}
}
