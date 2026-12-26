import {readFile, readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const folder = new URL('../db/migrations/',import.meta.url);

export async function migrate(db) {
  await db.query('SELECT pg_advisory_lock(264303094)');
  try {
    await db.query('CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const paths = (await readdir(folder)).filter(name => /^\d+.*\.sql$/.test(name)).sort();
    for (const name of paths) {
      if ((await db.query('SELECT 1 FROM schema_migration WHERE name=$1',[name])).rowCount) continue;
      // Migration files describe their original transaction boundaries. Mark each migration in that transaction.
      const sql = (await readFile(new URL(name,folder),'utf8')).trim()
        .replace(/^BEGIN\s*;\s*/i,'').replace(/\s*COMMIT\s*;\s*$/i,'');
      await db.query('BEGIN');
      try {
        await db.query(sql);
        await db.query('INSERT INTO schema_migration(name) VALUES ($1)',[name]);
        await db.query('COMMIT');
      } catch (error) { await db.query('ROLLBACK'); throw error; }
    }
  } finally { await db.query('SELECT pg_advisory_unlock(264303094)'); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL) throw new Error('请配置 DATABASE_URL');
  const {Client} = (await import('pg')).default;
  const db = new Client({connectionString:process.env.DATABASE_URL});
  await db.connect();
  try { await migrate(db); console.log('数据库迁移完成'); }
  finally { await db.end(); }
}
