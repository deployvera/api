// Public frontend variables and builder controls are compiled into the image.
// Frontend bundlers inline these at build time. PUBLIC_ (Astro/SvelteKit) is also an everyday runtime name
// (PUBLIC_URL), so a hand-written Dockerfile app only gets it when the user marks it build-time explicitly.
const FRAMEWORK_PREFIX = /^(NEXT_PUBLIC_|NUXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_)/;
const BUILDER_PREFIX = /^(NIXPACKS_|RAILPACK_|NPM_CONFIG_|PIP_|UV_)/;
export const inferredBuildTime = (key, buildPack) => FRAMEWORK_PREFIX.test(key) || BUILDER_PREFIX.test(key)
  || (buildPack !== 'dockerfile' && key.startsWith('PUBLIC_'))
  || ['NODE_ENV','CI','DEPLOYVERA_PHP_VERSION'].includes(key);
export function environmentScope(key, requested, previous, buildPack) {
 if(requested !== undefined && typeof requested !== 'boolean') {
  const error=new TypeError('buildTime must be boolean');error.code='ENV_SCOPE_INVALID';throw error;
 }
 const buildTime=requested ?? previous?.is_buildtime ?? inferredBuildTime(key, buildPack);
 return {options:{is_buildtime:buildTime,is_runtime:true,is_literal:previous?.is_literal??true},applyMode:buildTime||previous?.is_buildtime===true?'REBUILD':'RESTART'};
}

// DATABASE_URL/REDIS_URL use database wire protocols, never web URLs.
export function validateDatabaseProtocol(key, value) {
 if (["DATABASE_URL","REDIS_URL"].includes(key) && /^https?:\/\//i.test(String(value??"").trim())) {
  const error=new Error("ENV_DATABASE_PROTOCOL");error.code="ENV_DATABASE_PROTOCOL";throw error;
 }
}
