import { readFileSync } from 'node:fs';

// 模拟 Cloudflare D1 对云端日程 10 表模型的事务与外键行为。
// batch() 使用 BEGIN IMMEDIATE + COMMIT / ROLLBACK 包裹整批语句，任意约束失败整批回滚。
export async function cloudAgendaD1() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind: (...args) => ({
          first: () => stmt.get(...args) ?? null,
          all: () => ({ results: stmt.all(...args) }),
          run: () => ({ meta: { changes: Number(stmt.run(...args).changes) } }),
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
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(readFileSync(new URL('../../agenda/migrations/0001_cloud_agenda.sql', import.meta.url), 'utf8'));
    return { db, DB };
  } catch (error) {
    db.close();
    throw error;
  }
}
