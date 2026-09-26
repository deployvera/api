import redisClient from "../config/redis.js";

const TICKET_TTL_SECONDS = Number(process.env.DB_ADMIN_TICKET_TTL_SECONDS || 45);

/**
 * Adminer'a yalnız sunucu tarafından okunabilen, kısa ömürlü ve tek
 * kullanımlık bir bağlantı bileti bırakır. HTTP yanıtına hiçbir bağlantı
 * sırrı girmez; launch.php bileti Redis'ten GETDEL ile tüketir.
 */


/** Mongo yönetici sayfası için Adminer ile aynı Redis güvenlik modeli. */
