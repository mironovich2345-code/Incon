export interface Queryable {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

/** postgresql://… для production; pglite:memory | pglite:<путь> для локальной проверки и тестов. */
export async function openDb(url: string): Promise<Db> {
  if (url.startsWith('pglite:')) {
    const { PGlite } = await import('@electric-sql/pglite');
    const target = url.slice('pglite:'.length);
    const pg = target === 'memory' || !target ? new PGlite() : new PGlite(target);
    await pg.waitReady;
    return {
      query: async (sql, params) => (await pg.query(sql, params as any[])).rows as any[],
      tx: fn => pg.transaction(async t => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any[] })),
      exec: async sql => { await pg.exec(sql); },
      close: () => pg.close(),
    };
  }
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 10_000 });
  pool.on('error', () => { /* потеря idle-соединения не должна ронять процесс */ });
  return {
    query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
    tx: async fn => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({ query: async (sql, params) => (await client.query(sql, params as any[])).rows });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
    },
    exec: async sql => { await pool.query(sql); },
    close: () => pool.end(),
  };
}
