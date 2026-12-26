import {Pool} from 'pg';
import {resolve} from 'node:path';
import {createApp} from './app';
import {demoEnabled} from './auth';

async function main() {
  const {DATABASE_URL, ADMIN_USERNAME, ADMIN_PASSWORD} = process.env;
  if (!DATABASE_URL || !ADMIN_PASSWORD) throw new Error('请配置 DATABASE_URL 和 ADMIN_PASSWORD');
  const local = demoEnabled();
  if (!local && ADMIN_PASSWORD === '123456') throw new Error('请为部署环境配置独立的 ADMIN_PASSWORD');
  const pool = new Pool({connectionString:DATABASE_URL});
  try {
    await pool.query('SELECT 1');
    const port = Number(process.env.PORT || 3100);
    const app = await createApp(pool, {
      username: ADMIN_USERNAME || 'admin',
      password: ADMIN_PASSWORD,
      secureCookies: !local,
    });
    await app.listen(port, process.env.HOST || '127.0.0.1');
    const shutdown = async () => { await app.close(); await pool.end(); };
    process.once('SIGINT',shutdown);
    process.once('SIGTERM',shutdown);
    console.log('商城接口已启动于 ' + port + '，上传目录 ' + resolve(process.env.UPLOAD_DIR || '.data/uploads'));
  } catch (error) {
    await pool.end();
    throw error;
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
