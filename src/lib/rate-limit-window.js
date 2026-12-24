/*
 * Sabit pencere sayacı: INCR + EXPIRE + TTL tek Lua çağrısında, yani tek
 * gidiş-dönüşte ve atomik. Eski INCR sonra EXPIRE ikilisi, iki komut arasında
 * süreç/bağlantı düşerse süresiz anahtar bırakıp o kullanıcıyı kalıcı olarak
 * engelleyebilirdi. TTL'i olmayan anahtar (t < 0) de burada onarılır.
 */
export const RATE_WINDOW_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
local t = redis.call('TTL', KEYS[1])
if n == 1 or t < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  t = tonumber(ARGV[1])
end
return {n, t}`;

/** Pencerede kaç istek yapıldığını ve pencerenin kalan süresini (sn) döndürür. */
export async function hitWindow(redis, key, windowSeconds) {
  const reply = await redis.eval(RATE_WINDOW_SCRIPT, {
    keys: [key],
    arguments: [String(windowSeconds)],
  });
  const hits = Number(reply?.[0]);
  const ttl = Number(reply?.[1]);
  if (!Number.isSafeInteger(hits) || hits < 1) throw new Error("Rate limit script returned an invalid reply");
  return { hits, ttl: ttl > 0 ? ttl : windowSeconds };
}
