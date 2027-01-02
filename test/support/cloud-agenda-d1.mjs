import { readdirSync, readFileSync } from 'node:fs';

// 模拟 Cloudflare D1 对云端日程 10 表模型的事务与外键行为。
// batch() 使用 BEGIN IMMEDIATE + COMMIT / ROLLBACK 包裹整批语句，任意约束失败整批回滚。
export function asCloudAgendaD1(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind: (...args) => ({
          first: () => stmt.get(...args) ?? null,
          all: () => ({ results: stmt.all(...args) }),
          run: () => {
            // D1 batch 也逐条返回 SELECT 与 UPDATE ... RETURNING 的行，且只执行一次。
            if (!stmt.columns().length) return { meta: { changes: Number(stmt.run(...args).changes) } };
            const results = stmt.all(...args);
            return { results, meta: { changes: /^\s*SELECT\b/i.test(sql) ? 0 : results.length } };
          },
        }),
      };
    },
    batch(statements) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((stmt) => stmt.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 事务可能已由 SQLite 自动回滚
        }
        throw error;
      }
    },
  };
}

export async function cloudAgendaD1({ afterMigration } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const DB = asCloudAgendaD1(db);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const dir = new URL('../../agenda/migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter(file => /^\d+_.*\.sql$/.test(file)).sort()) {
      db.exec(readFileSync(new URL(file, dir), 'utf8'));
      afterMigration?.(db, file);
    }
    return { db, DB };
  } catch (error) {
    db.close();
    throw error;
  }
}
