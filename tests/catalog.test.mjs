import {before, after, test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import pg from 'pg';
import {startLocalDatabase} from '../scripts/local-db.mjs';
import {createApp} from '../apps/api/dist/app.js';
import {migrate} from '../scripts/migrations.mjs';
import {adminCredentials, openAdminSession} from './admin-session-fixture.mjs';

let db, pool, app, directory, base;
let adminCookie;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'anan-pg-'));
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const password = randomUUID();
  db = await startLocalDatabase({directory: join(directory,'db'), port, password});
  pool = new pg.Pool({host:'127.0.0.1', port, user:'postgres', database:'postgres', password});
  const client = await pool.connect();
  try { await migrate(client); } finally { client.release(); }
  await pool.query("INSERT INTO product(name,published) VALUES ('牧草',true),('草架',false)");
  await pool.query("INSERT INTO sku(product_id,name,price_cents) VALUES (1,'100g',1200),(1,'250g',2500)");
  app = await createApp(pool, adminCredentials);
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  adminCookie = await openAdminSession(base);
});
after(async () => {
  try { await app?.close(); await pool?.end(); } finally {
    await db?.stop(); if (directory) await rm(directory, {recursive:true, force:true});
  }
});
const products = async () => (await fetch(base + '/api/products')).json();
const freeze = (body, credential = adminCookie, id = 1) => fetch(base + '/api/admin/products/' + id + '/availability', {
  method:'PATCH', headers:{'content-type':'application/json',cookie:credential}, body:JSON.stringify(body)
});

test('顾客仅看到上架商品、各款规格与整数分价格', async () => {
  assert.deepEqual((await products()).map(({id,name,frozen,skus})=>({id,name,frozen,skus})), [{id:1,name:'牧草',frozen:false,skus:[
    {id:1,name:'100g',priceCents:1200},{id:2,name:'250g',priceCents:2500}
  ]}]);
});
test('管理员冻结与恢复对顾客可见，重复冻结结果相同', async () => {
  for (const frozen of [true,true,false]) {
    const res = await freeze({frozen});
    assert.equal(res.status,200);
    assert.deepEqual(await res.json(),{id:1,frozen});
    assert.equal((await products())[0].frozen,frozen);
  }
});
test('无效凭据无法改变商品状态', async () => {
  assert.equal((await freeze({frozen:true},'invalid')).status,401);
  assert.equal((await products())[0].frozen,false);
});
test('拒绝非布尔状态和不存在的商品', async () => {
  assert.equal((await freeze({frozen:'false'})).status,400);
  assert.equal((await freeze({frozen:true},adminCookie,99999)).status,404);
});

test('管理员用账号密码登录，浏览器会话退出后失效', async () => {
  const session = base + '/api/admin/auth/session';
  const login = (password) => fetch(base + '/api/admin/auth/login', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password}),
  });
  assert.equal((await fetch(session)).status, 401);
  assert.equal((await login('错误密码')).status, 401);

  const response = await login('123456');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {username: 'admin'});
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  const headers = {cookie: cookie.split(';', 1)[0]};
  assert.equal((await fetch(session, {headers})).status, 200);
  assert.equal((await fetch(base + '/api/admin/products', {headers})).status, 200);
  assert.equal((await fetch(base + '/api/products?includeAll=1', {headers})).status, 200);
  assert.equal((await fetch(base + '/api/admin/products', {headers:{authorization:'Bearer former-admin-token'}})).status, 401);

  const logout = await fetch(base + '/api/admin/auth/logout', {method: 'POST', headers});
  assert.equal(logout.status, 204);
  assert.equal((await fetch(session, {headers})).status, 401);
});
