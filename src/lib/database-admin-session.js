import redisClient from "../config/redis.js";
import { createAdminTicketIssuer } from "./database-admin-tickets.js";

const TICKET_TTL_SECONDS = Number(process.env.DB_ADMIN_TICKET_TTL_SECONDS || 45);
const issueAdminTicket = createAdminTicketIssuer(redisClient, TICKET_TTL_SECONDS);

/**
 * Adminer'a yalnız sunucu tarafından okunabilen, kısa ömürlü ve tek
 * kullanımlık bir bağlantı bileti bırakır. HTTP yanıtına hiçbir bağlantı
 * sırrı girmez; launch.php bileti Redis'ten GETDEL ile tüketir.
 */
export const issueDatabaseAdminTicket = (target) => issueAdminTicket("adminer", target);

/** phpMyAdmin (yalnız MySQL): pma-launch.php bileti tüketip signon oturumu kurar. */
export const issuePhpMyAdminTicket = (target) => issueAdminTicket("phpmyadmin", target);

/** Mongo yönetici sayfası için Adminer ile aynı Redis güvenlik modeli. */
export const issueMongoAdminTicket = (target) => issueAdminTicket("mongo", target);

/** Redis Commander: gateway bileti tüketip yalnız bu bağlantıya bağlı bir süreç açar. */
export const issueRedisAdminTicket = (target) => issueAdminTicket("redis", target);
