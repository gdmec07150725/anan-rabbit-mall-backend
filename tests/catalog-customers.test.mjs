import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from 'pg';
import {startLocalDatabase} from '../scripts/local-db.mjs';
import {createApp} from '../apps/api/dist/app.js';
import {adminCredentials, openAdminSession} from './admin-session-fixture.mjs';

let admin;
let directory, db, pool, app, base;

before(async () => {
  process.env.DEMO_MODE = '1';
  directory = await mkdtemp(join(tmpdir(), 'anan-customers-'));
  process.env.UPLOAD_DIR = join(directory, 'uploads');
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const password = randomUUID();
  db = await startLocalDatabase({directory: join(directory, 'db'), port, password});
  pool = new pg.Pool({host: '127.0.0.1', port, user: 'postgres', database: 'postgres', password});
  const migrations = new URL('../db/migrations/', import.meta.url);
  for (const filename of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    await pool.query(await readFile(new URL(filename, migrations), 'utf8'));
  }
  app = await createApp(pool, adminCredentials);
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  admin = await openAdminSession(base);
});

after(async () => {
  try { await app?.close(); await pool?.end(); } finally {
    await db?.stop();
    if (directory) await rm(directory, {recursive: true, force: true});
  }
});

function request(path, {method = 'GET', token, cookie, body} = {}) {
  return fetch(base + '/api' + path, {
    method,
    headers: {
      ...(token ? {authorization: 'Bearer ' + token} : {}),
      ...(cookie ? {cookie} : {}),
      ...(body ? {'content-type': 'application/json'} : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function json(path, options, expectedStatus = 200) {
  const response = await request(path, options);
  assert.equal(response.status, expectedStatus);
  return response.json();
}

function demo(name) {
  return json('/auth/demo', {method: 'POST', body: {name}}, 201);
}

test('商品规格可以互换名称并保留历史规格，关联分类不能删除', async () => {
  const category = await json('/admin/categories', {method: 'POST', cookie: admin, body: {name: '磨牙', sortOrder: 1}}, 201);
  const body = {
    name: '草砖', description: '试吃装', imageUrl: '', categoryId: category.id,
    published: true, homeOrder: 1, categoryOrder: 1, recommended: true,
    skus: [{name: '小号', priceCents: 1700}, {name: '大号', priceCents: 2400}, {name: '中号', priceCents: 2100}],
  };
  const {id} = await json('/admin/products', {method: 'POST', cookie: admin, body}, 201);
  const [{skus: [small, large, retired]}] = await json('/products?categoryId=' + category.id);
  await json('/admin/products/' + id, {method: 'PUT', cookie: admin, body: {...body, skus: [
    {...small, name: large.name}, {...large, name: small.name},
  ]}});
  const [product] = await json('/products?categoryId=' + category.id);
  assert.deepEqual(product.skus, [{...small, name: large.name}, {...large, name: small.name}]);
  assert.deepEqual((await pool.query('SELECT active FROM sku WHERE id = $1', [retired.id])).rows, [{active: false}]);
  assert.equal((await request('/admin/categories/' + category.id, {method: 'DELETE', cookie: admin})).status, 409);
});

test('顾客地址按身份隔离且并发新增后只有一个默认地址', async () => {
  const owner = await demo('收货人甲');
  const outsider = await demo('收货人乙');
  const address = {name: '王女士', phone: '13800138000', province: '浙江省', city: '杭州市', district: '上城区', detail: '八号', isDefault: true};
  const saved = await Promise.all(['八号', '九号'].map(detail => json('/addresses', {
    method: 'POST', token: owner.token, body: {...address, detail},
  }, 201)));
  for (const phone of ['1380013800', '138001380000', '138-0138000', '1380013800a']) {
    const body = {...address, phone};
    assert.equal((await request('/addresses', {method: 'POST', token: owner.token, body})).status, 400);
    assert.equal((await request('/addresses/' + saved[0].id, {method: 'PUT', token: owner.token, body})).status, 400);
  }
  const addresses = await json('/addresses', {token: owner.token});
  assert.equal(addresses.length, 2);
  assert.equal(addresses.filter(row => row.isDefault).length, 1);
  assert.equal((await request('/addresses/' + saved[0].id, {method: 'DELETE', token: outsider.token})).status, 404);
  assert.deepEqual(await json('/addresses', {token: outsider.token}), []);
  assert.deepEqual(await json('/me', {token: owner.token}), owner.user);
  const bound = await json('/me/phone', {method: 'POST', token: owner.token, body: {code: 'demo:13800138000'}});
  assert.equal(bound.phone, '13800138000');
});

test('活动库存并发领取保持一张且同一顾客重复请求保留原有记录', async () => {
  const first = await demo('领券顾客甲');
  const second = await demo('领券顾客乙');
  const group = await json('/admin/groups', {method: 'POST', cookie: admin, body: {name: '试吃活动'}}, 201);
  for (const {user} of [first, second]) {
    await request('/admin/customers/' + user.id + '/group', {method: 'PUT', cookie: admin, body: {groupId: group.id}});
  }
  const coupon = await json('/admin/coupons', {method: 'POST', cookie: admin, body: {
    groupId: group.id, name: '少量券', valueCents: 500, minSpendCents: 1500, quantity: 1, active: true,
    startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 60_000).toISOString(),
  }}, 201);
  const path = '/coupons/' + coupon.id + '/claim';
  const claimed = await Promise.all([first, second].map(({token}) => request(path, {method: 'POST', token})));
  assert.deepEqual(claimed.map(response => response.status).sort(), [201, 409]);
  const winner = claimed.findIndex(response => response.status === 201);
  const credential = [first, second][winner].token;
  assert.deepEqual(await claimed[winner].json(), await json(path, {method: 'POST', token: credential}, 201));
  const {available, claimed: owned} = await json('/coupons', {token: credential});
  assert.deepEqual(available, []);
  assert.equal(owned.length, 1);
  assert.deepEqual(Object.keys(await json('/me', {token: credential})).sort(), ['id', 'name', 'phone']);
});

test('图片上传先验证管理员会话，并通过公开路径返回正确类型', async () => {
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=', 'base64');
  const upload = (bytes, cookie) => {
    const data = new FormData();
    data.set('image', new Blob([bytes], {type: 'image/png'}), 'photo.png');
    return fetch(base + '/api/admin/images', {
      method: 'POST', headers: cookie ? {cookie} : undefined, body: data,
    });
  };
  assert.equal((await upload(pixel, 'invalid')).status, 401);
  assert.equal((await fetch(base + '/api/admin/images', {method: 'POST', headers: {
    'content-type': 'multipart/form-data',
  }})).status, 401);
  assert.equal((await upload(Buffer.from('not a PNG'), admin)).status, 400);
  const created = await upload(pixel, admin);
  assert.equal(created.status, 201);
  const {url} = await created.json();
  assert.match(url, /^\/uploads\/[a-f0-9-]+\.png$/);
  const loaded = await fetch(base + url);
  assert.equal(loaded.status, 200);
  assert.equal(loaded.headers.get('content-type'), 'image/png');
  assert.equal(loaded.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await loaded.arrayBuffer()), pixel);
});

test('真实登录和手机号绑定使用微信响应创建会话，演示凭证不适用于微信账号', async t => {
  const appid = 'wx-test-app';
  const secret = 'test-app-secret';
  const liveFetch = globalThis.fetch;
  const calls = [];
  process.env.WECHAT_APP_ID = appid;
  process.env.WECHAT_APP_SECRET = secret;
  t.after(() => {
    globalThis.fetch = liveFetch;
    delete process.env.WECHAT_APP_ID;
    delete process.env.WECHAT_APP_SECRET;
  });
  globalThis.fetch = (input, options) => {
    const url = new URL(input);
    if (url.origin !== 'https://api.weixin.qq.com') return liveFetch(input, options);
    calls.push({path: url.pathname, method: options.method, query: Object.fromEntries(url.searchParams), body: options.body ? JSON.parse(options.body) : undefined});
    if (url.pathname === '/sns/jscode2session') return Promise.resolve(Response.json({openid: 'wechat-test-user', session_key: 'not-a-store-token'}));
    if (url.pathname === '/cgi-bin/stable_token') return Promise.resolve(Response.json({access_token: 'test-access-token', expires_in: 7200}));
    return Promise.resolve(Response.json({
      errcode: 0, phone_info: {purePhoneNumber: '13800138001', countryCode: '86', watermark: {appid}},
    }));
  };

  const login = await json('/auth/wechat', {method: 'POST', body: {code: 'wx-login-code'}}, 201);
  assert.deepEqual(Object.keys(login.user).sort(), ['id', 'name', 'phone']);
  assert.equal(login.nicknamePending, true);
  assert.match(login.token, /^[0-9A-Za-z_-]{43}$/);
  assert.equal((await request('/me/phone', {method: 'POST', token: login.token, body: {code: 'demo:13800138000'}})).status, 400);
  const bound = await json('/me/phone', {method: 'POST', token: login.token, body: {code: 'wx-phone-code'}});
  assert.deepEqual(bound, {...login.user, phone: '13800138001'});
  assert.deepEqual(calls, [
    {path: '/sns/jscode2session', method: 'GET', query: {appid, secret, js_code: 'wx-login-code', grant_type: 'authorization_code'}, body: undefined},
    {path: '/cgi-bin/stable_token', method: 'POST', query: {}, body: {appid, secret, grant_type: 'client_credential', force_refresh: false}},
    {path: '/wxa/business/getuserphonenumber', method: 'POST', query: {access_token: 'test-access-token'}, body: {code: 'wx-phone-code'}},
  ]);

  const setNickname = (name, token = login.token) => json('/me/nickname', {method: 'POST', token, body: {name}});
  assert.equal((await request('/me/nickname', {method: 'POST', body: {name: 'NaN'}})).status, 401);
  assert.equal((await request('/me/nickname', {method: 'POST', token: login.token, body: {name: ' '}})).status, 400);
  const saved = {...bound, name: 'NaN'};
  assert.deepEqual(await setNickname('  NaN  '), saved);
  const next = await json('/auth/wechat', {method: 'POST', body: {code: 'wx-login-code-2'}}, 201);
  assert.equal(next.nicknamePending, false);
  assert.deepEqual(next.user, saved);
  assert.deepEqual(await setNickname('其他名字', next.token), saved);
  const demoUser = await demo('微信顾客');
  assert.deepEqual(await setNickname('演示账号不可修改', demoUser.token), demoUser.user);
  assert.equal((await json('/admin/customers/' + login.user.id, {cookie: admin})).name, 'NaN');

  await pool.query('UPDATE customer_session SET expires_at = now() WHERE customer_id = $1', [login.user.id]);
  assert.equal((await request('/me', {token: login.token})).status, 401);
});

test('商品详情保存并按顺序读取图文，普通列表只保留摘要', async () => {
  const plain = {
    name: '图文草饼', description: '原有描述内容', imageUrl: '', categoryId: null,
    published: true, homeOrder: 0, categoryOrder: 0, recommended: false,
    skus: [{name: '100g', priceCents: 1900}],
  };
  const {id} = await json('/admin/products', {method: 'POST', cookie: admin, body: plain}, 201);
  const publicPath = '/products/' + id;
  const savePath = '/admin/products/' + id;
  const before = await json(publicPath);
  assert.equal(before.description, plain.description);
  assert.deepEqual(before.descriptionBlocks, []);
  const blocks = [
    {type: 'heading', text: '鲜草压制'},
    {type: 'image', url: '/uploads/grass.webp', alt: '草饼外观'},
    {type: 'text', text: '使用提摩西牧草。\n建议密封保存。'},
  ];
  await json(savePath, {method: 'PUT', cookie: admin, body: {...plain, skus: before.skus, descriptionBlocks: blocks}});
  const saved = await json(publicPath);
  assert.deepEqual(saved.descriptionBlocks, blocks);
  assert.equal(saved.description, blocks[2].text);
  const [listed] = (await json('/products')).filter(product => product.id === id);
  assert.equal(listed.description, blocks[2].text);
  assert.equal('descriptionBlocks' in listed, false);
  assert.deepEqual((await json('/admin/products', {cookie: admin})).find(product => product.id === id).descriptionBlocks, blocks);

  const update = {method: 'PUT', cookie: admin, body: {...plain, skus: before.skus}};
  await json(savePath, update);
  assert.deepEqual((await json(publicPath)).descriptionBlocks, blocks);
  const invalid = [{type: 'image', url: 'https://example.org/photo.png'}];
  assert.equal((await request(savePath, {...update, body: {...update.body, descriptionBlocks: invalid}})).status, 400);
  assert.deepEqual((await json(publicPath)).descriptionBlocks, blocks);
  await json(savePath, {...update, body: {...update.body, descriptionBlocks: []}});
  const cleared = await json(publicPath);
  assert.deepEqual(cleared.descriptionBlocks, []);
  assert.equal(cleared.description, '');
  await json(savePath, {...update, body: {...update.body, published: false}});
  assert.equal((await request(publicPath)).status, 404);
});

test('富文本保留受支持的格式，转换已有图文并输出微信节点', async () => {
  const plain = {
    name: '富文本测试商品', description: '旧文字与 <字符>', imageUrl: '', categoryId: null,
    published: true, homeOrder: 10, categoryOrder: 10, recommended: false,
    skus: [{name: '100g', priceCents: 1900}],
  };
  const {id} = await json('/admin/products', {method: 'POST', cookie: admin, body: plain}, 201);
  const read = () => json('/products/' + id);
  const adminRead = async () => (await json('/admin/products', {cookie: admin})).find(item => item.id === id);
  assert.equal((await adminRead()).descriptionHtml, '<p>旧文字与 &lt;字符&gt;</p>');
  const skus = (await read()).skus;
  const save = body => json('/admin/products/' + id, {method: 'PUT', cookie: admin, body: {...plain, skus, ...body}});
  await save({descriptionBlocks: [{type: 'heading', text: '使用说明'}, {type: 'image', url: '/uploads/fit.jpg', alt: '实拍'}]});
  assert.equal((await adminRead()).descriptionHtml, '<h2>使用说明</h2><img src="/uploads/fit.jpg" alt="实拍" /><p><em>实拍</em></p>');

  await save({descriptionHtml: '<h2>保存</h2><p><strong>注意</strong> 与 <em>补充</em></p><ul><li><p>一条</p></li></ul><img src="/uploads/fit.jpg" alt="实拍" /><img src="https://example.org/outside.jpg" /><table><tr><td>保留文字</td></tr></table>'});
  const stored = await adminRead();
  assert.match(stored.descriptionHtml, /<p><strong>注意<\/strong> 与 <em>补充<\/em><\/p>/);
  assert.match(stored.descriptionHtml, /<ul><li><p>一条<\/p><\/li><\/ul>/);
  assert.equal(stored.descriptionHtml.includes('outside.jpg'), false);
  assert.equal(stored.descriptionHtml.includes('<table>'), false);
  assert.equal(stored.description, '注意 与 补充');
  const customer = await read();
  assert.deepEqual(customer.descriptionNodes.map(node => node.name), ['h2', 'p', 'ul', 'img', undefined]);
  assert.deepEqual(customer.descriptionNodes[3].attrs, {src: '/uploads/fit.jpg', alt: '实拍'});
  assert.equal('descriptionHtml' in customer, false);

  await save({descriptionHtml: '<p></p>'});
  const cleared = await adminRead();
  assert.equal(cleared.descriptionHtml, '');
  assert.equal(cleared.description, '');
  assert.deepEqual((await read()).descriptionNodes, []);
});

test('首页配置只能由管理员更新，顾客看到有效轮播和宣传栏', async () => {
  const getPublic = () => json('/home-content');
  const initial = await getPublic();
  assert.equal(initial.promotion.title, '兔兔的\n日常好物');
  assert.deepEqual(initial.banners, []);
  assert.equal((await request('/admin/home-content')).status, 401);
  const config = await json('/admin/home-content', {cookie: admin});
  const item = {
    name: '首页轮播测试商品', description: '', imageUrl: '', categoryId: null,
    published: true, homeOrder: 0, categoryOrder: 0, recommended: false,
    skus: [{name: '单件', priceCents: 1700}],
  };
  const {id} = await json('/admin/products', {method: 'POST', cookie: admin, body: item}, 201);
  const {id: unpublished} = await json('/admin/products', {
    method: 'POST', cookie: admin, body: {...item, name: '下架目标商品', published: false},
  }, 201);
  const draft = {
    revision: config.revision,
    promotion: {enabled: true, title: '兔兔精选', subtitleMode: 'custom', subtitle: '本周推荐', buttonLabel: '查看商品', productId: id},
    banners: [
      {imageUrl: '/uploads/demo-hay.jpg', alt: '推荐商品', productId: id, enabled: true},
      {imageUrl: '/uploads/demo-bowl.jpg', alt: '下架商品', productId: unpublished, enabled: true},
      {imageUrl: '/uploads/demo-hay.jpg', alt: '暂存', productId: null, enabled: false},
      {imageUrl: '/uploads/demo-bowl.jpg', alt: '宣传图片', productId: null, enabled: true},
    ],
  };
  const put = (body, cookie = admin) => request('/admin/home-content', {method: 'PUT', cookie, body});
  assert.equal((await put(draft, 'incorrect')).status, 401);
  assert.equal((await put({...draft, banners: [{...draft.banners[0], imageUrl: 'https://other.example/image.jpg'}]})).status, 400);
  assert.equal((await put({...draft, banners: [{...draft.banners[0], productId: 2147483647}]})).status, 400);
  assert.equal((await put({...draft, promotion: {...draft.promotion, title: '第一行\n第二行\n第三行'}})).status, 400);
  const response = await put(draft);
  assert.equal(response.status, 200);
  const saved = await response.json();
  assert.equal(saved.revision, config.revision + 1);
  assert.deepEqual(saved.banners, draft.banners);
  assert.equal((await put(draft)).status, 409);
  const published = await getPublic();
  assert.equal(published.promotion.subtitle, '本周推荐');
  assert.equal(published.promotion.productId, id);
  assert.deepEqual(published.banners, [
    {imageUrl: '/uploads/demo-hay.jpg', alt: '推荐商品', productId: id},
    {imageUrl: '/uploads/demo-bowl.jpg', alt: '宣传图片', productId: null},
  ]);
  assert.equal('revision' in published, false);
  await json('/admin/products/' + id, {method: 'PUT', cookie: admin, body: {...item, published: false}});
  const afterUnpublish = await getPublic();
  assert.equal(afterUnpublish.promotion.productId, null);
  assert.deepEqual(afterUnpublish.banners, [published.banners[1]]);
});

test('商品图有序保存，首图作为封面，兼容单图和清空操作', async () => {
  const baseProduct = {
    name:'相册测试', categoryId:null, published:true, description:'展示图片',
    homeOrder:0, categoryOrder:0, recommended:false, skus:[{name:'单件',priceCents:900}],
  };
  const a='/uploads/cover.jpg', b='/uploads/other.png', c='https://example.org/three.webp';
  const {id}=await json('/admin/products',{method:'POST',cookie:admin,body:{...baseProduct,imageUrls:[a,b,c]}},201);
  const detail=()=>json('/products/'+id);
  const skus=(await detail()).skus;
  const update=(fields, status=200)=>json('/admin/products/'+id,{
    method:'PUT',cookie:admin,body:{...baseProduct,skus,...fields},
  },status);
  assert.deepEqual((await detail()).imageUrls,[a,b,c]);
  assert.deepEqual((await json('/admin/products',{cookie:admin})).find(p=>p.id===id).imageUrls,[a,b,c]);
  await update({imageUrls:[c,b,a],imageUrl:a});
  const card=(await json('/products?view=home')).find(p=>p.id===id);
  assert.equal(card.imageUrl,c);
  assert.equal('imageUrls' in card,false);
  for (const imageUrls of [[a,a],[a,''],[a,'javascript:alert(1)'],[a,'/uploads/../a.jpg'],null,'oops',
    Array.from({length:10},(_,i)=>'/uploads/'+i+'.jpg')]) await update({imageUrls},400);
  assert.deepEqual((await detail()).imageUrls,[c,b,a]);
  await update({imageUrl:c});
  assert.deepEqual((await detail()).imageUrls,[c,b,a]);
  await update({imageUrl:a});
  assert.deepEqual((await detail()).imageUrls,[a,b]);
  await update({imageUrls:[]});
  assert.deepEqual((await detail()).imageUrls,[]);
  assert.equal((await detail()).imageUrl,'');
  await update({imageUrl:a});
  assert.deepEqual((await detail()).imageUrls,[a]);
});
