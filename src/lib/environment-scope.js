// Public frontend variables and builder controls are compiled into the image.
 if(requested !== undefined && typeof requested !== 'boolean') {
  const error=new TypeError('buildTime must be boolean');error.code='ENV_SCOPE_INVALID';throw error;
 }
 return {options:{is_buildtime:buildTime,is_runtime:true,is_literal:previous?.is_literal??true},applyMode:buildTime||previous?.is_buildtime===true?'REBUILD':'RESTART'};
}
