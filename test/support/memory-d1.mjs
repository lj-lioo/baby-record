import { readFileSync } from 'node:fs';

// 只模拟 Worker 使用的 D1 接口。每个调用者负责关闭自己的内存库。
export async function memoryD1() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind: (...args) => ({
        first: () => stmt.get(...args),
        all: () => ({ results: stmt.all(...args) }),
        run: () => ({ meta: { changes: stmt.run(...args).changes } }),
      }) };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(stmt => stmt.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  try {
    db.exec(readFileSync(new URL('../../sync/worker/migrations/0001_init.sql', import.meta.url), 'utf8'));
    return { db, DB };
  } catch (error) {
    db.close();
    throw error;
  }
}
