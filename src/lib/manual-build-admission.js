import{authenticatedResourceActor}from"./shared-service-context.js";
import redis from '../config/redis.js';
import{withUser}from'./db-context.js';
import{makeManualBuildPolicy}from'./manual-build-policy.js';
import{getDeployment}from'./coolify.js';
// `<iş yükü>/engine-<sürüm>` motor derlemesidir (runtime.js manualBuildRef); Coolify bu kimliği bilmez.
const getBuild=async ref=>{
 const [workload,build]=ref.split('/');
 if(!build)return getDeployment(ref);
 const {engineBuildLog}=await import('./runtime.js');
 return engineBuildLog({engine_workload_id:workload},build);
};
const policy=makeManualBuildPolicy({redis,getBuild,isAdmin:async id=>{
 const [user]=await withUser(id,tx=>tx`SELECT role FROM users WHERE id=${id}`);
 if(!user)throw Error('AUTH_REQUIRED');return user.role==='admin';
}});

export const admitManualBuild=(userId,create)=>policy(authenticatedResourceActor()??userId,create);
