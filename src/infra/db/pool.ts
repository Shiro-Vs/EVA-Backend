import pg from 'pg';

/**
 * Conexiones con la base. Si la base corta una (mantenimiento, reinicio, red), `pg` avisa con un evento `error`; un evento
 * `error` que nadie escucha termina el proceso. Se escucha en el grupo (conexiones libres) y en cada conexión (en uso):
 * la rota se descarta sola y la siguiente petición abre otra.
 */
export function createPool(connectionString: string, onError: (err: Error) => void, options: pg.PoolConfig = {}): pg.Pool {
  // Con todas las conexiones ocupadas se espera un máximo y se responde 503, en vez de dejar la petición colgada.
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 15_000, keepAlive: true, ...options });
  pool.on('error', onError);
  pool.on('connect', (client) => { client.on('error', onError); });
  return pool;
}
