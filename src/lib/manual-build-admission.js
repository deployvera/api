import{authenticatedResourceActor}from"./shared-service-context.js";
import redis from '../config/redis.js';
import{withUser}from'./db-context.js';
import{makeManualBuildPolicy}from'./manual-build-policy.js';
import{getDeployment}from'./coolify.js';
 const [user]=await withUser(id,tx=>tx`SELECT role FROM users WHERE id=${id}`);
 if(!user)throw Error('AUTH_REQUIRED');return user.role==='admin';
}});

export const admitManualBuild=(userId,create)=>policy(authenticatedResourceActor()??userId,create);
