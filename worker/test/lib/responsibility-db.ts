import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../../src/shared.ts';

const MIGRATIONS = fileURLToPath(new URL('../../migrations', import.meta.url));

function asD1(db: DatabaseSync): Env['DB'] {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      let params: unknown[] = [];
      const query = {
        bind(...args: unknown[]) {
          params = args.map((value) => (value === undefined ? null : value));
          return query;
        },
        async first() {
          return stmt.get(...(params as never[])) ?? null;
        },
        async all() {
          return { results: stmt.all(...(params as never[])), success: true };
        },
        async run() {
          const result = stmt.run(...(params as never[]));
          return {
            success: true,
            meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) },
          };
        },
      };
      return query;
    },
    async batch(statements: { run(): Promise<unknown> }[]) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as Env['DB'];
}

/** Real migrations over node:sqlite, with the small D1 surface these modules use. */
export function responsibilityDb(): { db: DatabaseSync; env: Env } {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return { db, env: { DB: asD1(db) } as unknown as Env };
}
