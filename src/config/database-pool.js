const DEFAULT_POOL_MAX = 10;

// Boş/geçersiz değerde varsayılan; 0 geçerli ve "zaman aşımı yok" demektir.
function nonNegativeInteger(value, fallback) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Havuz boyutu ve sunucu tarafı zaman aşımları. Takılan sorgu ya da yarıda
 * kalmış işlem bağlantıyı (ve satır kilitlerini) süresiz tutmasın diye
 * oturum parametresi olarak gönderilir. Env ile ayarlanabilir; 0 = kapalı.
 */
export function databasePoolOptions(env = process.env) {
  const max = nonNegativeInteger(env.DB_POOL_MAX, DEFAULT_POOL_MAX);
  return {
    max: max > 0 ? max : DEFAULT_POOL_MAX,
    connection: {
      statement_timeout: nonNegativeInteger(env.DB_STATEMENT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS),
      idle_in_transaction_session_timeout: nonNegativeInteger(
        env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS, DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      ),
    },
  };
}
