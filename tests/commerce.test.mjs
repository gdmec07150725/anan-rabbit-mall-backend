import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createCipheriv, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import pg from 'pg';
import ExcelJS from 'exceljs';
import { startLocalDatabase } from '../scripts/local-db.mjs';
import { migrate } from '../scripts/migrations.mjs';
import { createApp } from '../apps/api/dist/app.js';
import { issueCustomerSession } from '../apps/api/dist/auth.js';
import { WechatPayment } from '../apps/api/dist/wechat-payment.js';
import {adminCredentials, openAdminSession} from './admin-session-fixture.mjs';

let db, pool, app, directory, base, shopper, outsider, address, foreignAddress, coupon, sku;
let admin;
const testKey = randomBytes(32);
const signingKeys = generateKeyPairSync('rsa',{modulusLength:2048});
const publicKeyId = 'PUB_KEY_ID_0000000001';
const notifications = new WechatPayment('wx0000000000000000','1234567890','01',publicKeyId,
  'https://example.test/api/checkout/payments/wechat-notify',testKey,
  signingKeys.privateKey.export({type:'pkcs8',format:'pem'}),
  signingKeys.publicKey.export({type:'spki',format:'pem'}));

function signedNotice(trade,eventType='TRANSACTION.SUCCESS') {
  const nonce = randomBytes(6).toString('hex');
  const associatedData = 'transaction';
  const cipher = createCipheriv('aes-256-gcm',testKey,nonce);
  cipher.setAAD(Buffer.from(associatedData));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(trade)),cipher.final(),cipher.getAuthTag()]);
  const body = {
    event_type:eventType,
    resource:{algorithm:'AEAD_AES_256_GCM',ciphertext:encrypted.toString('base64'),associated_data:associatedData,nonce},
  };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const message = [timestamp,nonce,JSON.stringify(body),''].join('\n');
  return {body,headers:{
    'wechatpay-timestamp':timestamp,
    'wechatpay-nonce':nonce,
    'wechatpay-serial':publicKeyId,
    'wechatpay-signature':sign('RSA-SHA256',Buffer.from(message),signingKeys.privateKey).toString('base64'),
  }};
}

const trades = new Map();
const refunds = new Map();
let refundRequests = 0;
let shippingUploads = 0;
const shippingByTransaction = new Map();

async function mockShipping(path, payload) {
  if (path.endsWith('/get_delivery_list')) return { errcode:0,delivery_list:[{delivery_id:'SF',delivery_name:'顺丰速运'}] };
  if (path.endsWith('/get_order')) return {
    errcode:0,order:{shipping:shippingByTransaction.get(payload.transaction_id)},
  };
  assert.ok(path.endsWith('/upload_shipping_info'));
  shippingUploads++;
  assert.equal(payload.order_key.order_number_type,2);
  assert.equal(payload.delivery_mode,1);
  assert.equal(payload.payer.openid,'test-wechat-openid');
  assert.equal(payload.shipping_list[0].contact.receiver_contact,'****8001');
  shippingByTransaction.set(payload.order_key.transaction_id,{ finish_shipping_count:1,shipping_list:payload.shipping_list });
  return { errcode:0 };
}
let prepaid = 0;
const paymentClient = {
  appid: 'wx0000000000000000',
  mchid: '1234567890',
  async prepay(number, openid, total) {
    prepaid++;
    trades.set(number, {
      appid:this.appid,mchid:this.mchid,out_trade_no:number,trade_state:'NOTPAY',
      payer:{openid},amount:{total,currency:'CNY'},
    });
    return 'test-prepay-' + number;
  },
  payParameters(prepayId) {
    return {package:'prepay_id=' + prepayId};
  },
  async query(number) { return trades.get(number) ?? null; },
  async close(number) {
    const trade = trades.get(number);
    if (trade?.trade_state === 'SUCCESS') throw new Error('Already paid');
    if (trade) trade.trade_state = 'CLOSED';
  },
  async refund(number,transactionId,total) {
    refundRequests++;
    const trade = [...trades.values()].find(trade => trade.transaction_id === transactionId);
    assert.ok(trade);
    assert.equal(trade.amount.total,total);
    const result = {
      out_refund_no:number, out_trade_no:trade.out_trade_no, transaction_id:transactionId,
      status:'PROCESSING',amount:{refund:total,total},
    };
    refunds.set(number,result);
    return result;
  },
  async queryRefund(number) { return refunds.get(number) ?? null; },
  readRefundNotice(headers,raw) {
    return notifications.readRefundNotice(headers,raw);
  },
  readNotice(headers, raw) {
    return notifications.readNotice(headers,raw);
  },
};
const auth = credential => typeof credential === 'string' ? {authorization:'Bearer ' + credential} : credential;
async function call(path,{token,method='GET',body,status=200}={}) {
  const response = await fetch(base + '/api' + path,{
    method,headers:{...(token ? auth(token) : {}),...(body===undefined ? {} : {'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status,status,path + ': ' + text);
  return text && JSON.parse(text);
}
const put = (path,body,token,status=200) => call(path,{method:'PUT',token,body,status});
const post = (path,body,token,status=201) => call(path,{method:'POST',token,body,status});
const patch = (path,body,token,status=200) => call(path,{method:'PATCH',token,body,status});
const del = (path,token,status=200) => call(path,{method:'DELETE',token,status});

before(async () => {
  process.env.DEMO_MODE='1';
  process.env.WECHAT_APP_ID=paymentClient.appid;
  directory = await mkdtemp(join(tmpdir(),'anan-commerce-'));
  process.env.UPLOAD_DIR = join(directory,'uploads');
  const server = createServer();
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const password = randomUUID();
  db = await startLocalDatabase({directory:join(directory,'db'),port,password});
  pool = new pg.Pool({host:'127.0.0.1',port,user:'postgres',database:'postgres',password});
  const client = await pool.connect();
  try { await migrate(client); }
  finally {client.release();}
  app = await createApp(pool,adminCredentials,() => paymentClient,mockShipping);
  await app.listen(0,'127.0.0.1');
  base = await app.getUrl();
  admin = {cookie: await openAdminSession(base)};
  shopper = await post('/auth/demo',{name:'测试顾客'});
  outsider = await post('/auth/demo',{name:'其他顾客'});
  await post('/me/phone',{code:'demo:13800138000'},shopper.token,200);
  const recipient={name:'收货人',phone:'13800138000',province:'上海市',city:'上海市',district:'浦东新区',detail:'样例道路 28 号',isDefault:true};
  address = await post('/addresses',recipient,shopper.token);
  foreignAddress = await post('/addresses',recipient,outsider.token);
  const [{id: groupId}] = (await pool.query("INSERT INTO customer_group(name) VALUES ('内部名单') RETURNING id")).rows;
  await put('/admin/customers/'+shopper.user.id+'/group',{groupId},admin);
  const [{id: couponId}] = (await pool.query(`
    INSERT INTO coupon(group_id,name,value_cents,min_spend_cents,starts_at,ends_at,quantity)
    VALUES ($1,'减三元',300,2000,now()-interval '1 day',now()+interval '1 day',1) RETURNING id
  `,[groupId])).rows;
  const claim = await post('/coupons/'+couponId+'/claim',{},shopper.token);
  coupon = claim.id;
  await post('/coupons/'+couponId+'/claim',{},outsider.token,404);
  const product = await post('/admin/products',{
    name:'商品 A',description:'规格可选',imageUrl:'',categoryId:null,published:true,
    homeOrder:0,categoryOrder:0,recommended:true,skus:[{name:'120g',priceCents:2500}],
  },admin);
  sku = (await call('/products')).find(item => item.id === product.id).skus[0];
});

after(async () => {
  try { await app?.close(); await pool?.end(); }
  finally { await db?.stop(); if(directory) await rm(directory,{recursive:true,force:true}); }
});

test('暂停接单覆盖试算、直接下单及零元支付，商品仍可浏览',async () => {
  const previous = process.env.ORDER_INTAKE_ENABLED;
  const body={items:[{skuId:sku.id,quantity:1}],addressId:address.id,requestId:'paused-order-123',expectedTotalCents:0};
  try {
    process.env.ORDER_INTAKE_ENABLED='0';
    for (const path of ['/orders/quote','/orders','/checkout/payments']) {
      const error=await post(path,body,shopper.token,409);
      assert.match(error.message,/暂时停止接单/);
    }
    assert.ok((await call('/products')).length);
    assert.equal((await call('/orders',{token:shopper.token})).length,0);
    assert.equal(prepaid,0);
  } finally {
    if (previous === undefined) delete process.env.ORDER_INTAKE_ENABLED;
    else process.env.ORDER_INTAKE_ENABLED=previous;
  }
});

test('分组信息不外泄；其他顾客的地址不能用于下单',async () => {
  const customer=await call('/me',{token:shopper.token});
  assert.deepEqual(Object.keys(customer).sort(),['id','name','phone']);
  const coupons=await call('/coupons',{token:shopper.token});
  assert.equal(coupons.claimed[0].id,coupon);
  assert.equal(JSON.stringify(coupons).includes('group'),false);
  await post('/orders/quote',{items:[{skuId:sku.id,quantity:1}],addressId:foreignAddress.id},shopper.token,400);
});

test('防重复下单、订单明细只读，包裹与 Excel 汇总正确',async () => {
  const body={items:[{skuId:sku.id,quantity:2}],addressId:address.id,couponId:coupon,requestId:'flow-order-123'};
  const quote=await post('/orders/quote',body,shopper.token);
  assert.equal(quote.totalCents,5500);
  const [first,replayed]=await Promise.all([post('/orders',body,shopper.token),post('/orders',body,shopper.token)]);
  assert.equal(first.id,replayed.id);
  assert.equal(first.address.detail,'样例道路 28 号');
  const id=first.id;
  await put('/addresses/'+address.id,{...first.address,detail:'其他地址',isDefault:true},shopper.token);
  const visible=await call('/orders/'+id,{token:shopper.token});
  assert.equal(visible.address.detail,first.address.detail);
  await call('/orders/'+id,{token:outsider.token,status:404});
  const editPath='/admin/orders/'+id+'/items';
  const draft={items:[{skuId:sku.id,quantity:1}]};
  await post(editPath+'/preview',draft,admin,404);
  await patch(editPath,draft,admin,404);
  assert.equal((await call('/admin/orders/'+id,{token:admin})).totalCents,5500);
  await patch('/admin/orders/'+id+'/status',{status:'confirmed'},admin);
  const fields={carrier:'顺丰',trackingNumber:'SF0001',shippedAt:new Date().toISOString()};
  const pkg=await post('/admin/orders/'+id+'/packages',fields,admin);
  const multiple=await post('/admin/orders/'+id+'/packages',{...fields,trackingNumber:'SF0002'},admin);
  assert.equal(multiple.packages.length,2);
  const target='/admin/orders/'+id+'/packages/'+pkg.packages[0].id;
  await put(target,{...fields,trackingNumber:'SF0011'},admin);
  await patch('/admin/orders/'+id+'/status',{status:'shipped'},admin);
  assert.deepEqual((await call('/orders/'+id,{token:shopper.token})).packages.map(x=>x.trackingNumber),['SF0011','SF0002']);
  await del(target,admin);
  assert.equal((await call('/orders/'+id,{token:shopper.token})).packages[0].trackingNumber,'SF0002');
  assert.ok((await call('/admin/orders/'+id,{token:admin})).audit.every(entry=>entry.actorAccount===adminCredentials.username));
  await pool.query("INSERT INTO order_audit(order_id,action,before,after) VALUES ($1,'历史记录','{}','{}')",[id]);
  assert.equal((await call('/admin/orders/'+id,{token:admin})).audit[0].actorAccount,null);
  const now = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const query='?from='+now+'&to='+now;
  const report=await call('/admin/reports'+query,{token:admin});
  assert.deepEqual(report.summary,{orderCount:1,totalCents:5500});
  const res=await fetch(base+'/api/admin/reports.xlsx'+query,{headers:auth(admin)});
  assert.equal(res.status,200);
  const workbook=new ExcelJS.Workbook();
  await workbook.xlsx.load(await res.arrayBuffer());
  assert.equal(workbook.getWorksheet('汇总').getCell('C2').value,55);
  assert.equal(workbook.getWorksheet('明细').getCell('A2').value,first.orderNumber);
});

test('商品售罄阻止新单，恢复后可下单，取消后金额排除统计',async () => {
  const [product]=await call('/products');
  const toggle='/admin/products/'+product.id+'/availability';
  const body={items:[{skuId:sku.id,quantity:4}],addressId:address.id,requestId:'another-order-123'};
  await patch(toggle,{frozen:true},admin);
  await post('/orders',body,shopper.token,409);
  await patch(toggle,{frozen:false},admin);
  const accepted=await post('/orders',body,shopper.token);
  assert.equal(accepted.shippingCents,0);
  await patch('/admin/orders/'+accepted.id+'/status',{status:'cancelled'},admin);
  assert.deepEqual((await call('/admin/reports',{token:admin})).summary,{orderCount:1,totalCents:5500});
});


test('微信付款后生成订单，退款和发货同步可安全重试',async () => {
  const user = await issueCustomerSession(pool,'test-wechat-openid','微信付款顾客');
  await pool.query("UPDATE customer SET phone='13800138001' WHERE id=$1",[user.user.id]);
  const recipient = await post('/addresses',{
    name:'付款顾客',phone:'13800138001',province:'上海市',city:'上海市',district:'浦东新区',
    detail:'支付测试 12 号',isDefault:true,
  },user.token);
  const payments = '/checkout/payments';
  const body = {items:[{skuId:sku.id,quantity:1}],addressId:recipient.id,requestId:'wechat-checkout-1'};
  const quote = await post('/orders/quote',body,user.token);
  await post('/orders',body,user.token,409);
  await post(payments,{...body,expectedTotalCents:1},user.token,409);
  const payload = {...body,expectedTotalCents:quote.totalCents};
  const [first,retry] = await Promise.all([
    post(payments,payload,user.token),post(payments,payload,user.token),
  ]);
  assert.equal(first.number,retry.number);
  assert.equal(prepaid,1);
  assert.ok(first.parameters.package.startsWith('prepay_id='));
  assert.deepEqual(await call('/orders',{token:user.token}),[]);
  assert.deepEqual(await call('/admin/orders?customerId='+user.user.id,{token:admin}),[]);
  assert.equal((await call(payments+'/'+first.number,{token:user.token})).status,'pending');
  await call(payments+'/'+first.number,{token:outsider.token,status:404});

  const replacement = await post(payments,{
    ...payload, items:[{skuId:sku.id,quantity:2}], expectedTotalCents:5800, requestId:'wechat-checkout-2',
  },user.token);
  assert.notEqual(replacement.number,first.number);
  assert.equal((await call(payments+'/'+first.number,{token:user.token})).status,'closed');
  assert.deepEqual(await call('/orders',{token:user.token}),[]);

  const trade = trades.get(replacement.number);
  Object.assign(trade,{trade_state:'SUCCESS',transaction_id:'test-wechat-transaction',success_time:new Date().toISOString()});
  const notify = payments + '/wechat-notify';
  const notice = signedNotice(trade);
  await post(notify,notice.body,undefined,400);
  await post(notify,{...notice.body,event_type:'tampered'},notice.headers,400);
  const wrongAmount = signedNotice({...trade,amount:{total:1,currency:'CNY'}});
  await post(notify,wrongAmount.body,wrongAmount.headers,502);
  assert.deepEqual(await call('/orders',{token:user.token}),[]);
  const [result] = await Promise.all([
    call(payments+'/'+replacement.number,{token:user.token}),
    post(notify,notice.body,notice.headers,204),
    post(notify,notice.body,notice.headers,204),
  ]);
  assert.equal(result.status,'paid');
  const orders = await call('/orders',{token:user.token});
  assert.equal(orders.length,1);
  assert.equal(orders[0].id,result.order.id);
  assert.equal(orders[0].status,'confirmed');
  assert.equal(orders[0].totalCents,5800);
  assert.ok(orders[0].paidAt);
  await patch('/admin/orders/'+orders[0].id+'/status',{status:'cancelled'},admin,409);
  await patch('/admin/orders/'+orders[0].id+'/items',payload,admin,404);
  const baseOrder = '/admin/orders/' + orders[0].id;
  const refundPath = baseOrder + '/refund';
  await post(refundPath,{},user.token,401);
  const [one,two] = await Promise.all([post(refundPath,{},admin),post(refundPath,{},admin)]);
  assert.equal(one.refundStatus,'processing');
  assert.equal(two.refundStatus,'processing');
  assert.equal(refundRequests,1);
  const shipping = {carrier:'顺丰速运',trackingNumber:'SF123456789012',shippedAt:new Date().toISOString()};
  await post(baseOrder+'/packages',shipping,admin,409);
  const {status: _status,...refundFields} = refunds.get('REFUND-' + orders[0].orderNumber);
  const refunded = signedNotice({...refundFields,mchid:paymentClient.mchid,refund_status:'SUCCESS'},'REFUND.SUCCESS');
  await post(notify+'/refund',refunded.body,refunded.headers,204);
  await post(notify+'/refund',refunded.body,refunded.headers,204);
  const cancelled = await call(baseOrder,{token:admin});
  assert.equal(cancelled.refundStatus,'success');
  assert.equal(cancelled.status,'cancelled');
  assert.ok(cancelled.audit.some(entry => entry.action==='微信退款状态' && entry.actorAccount===adminCredentials.username));

  const shipmentPayment = await post(payments,{...payload,requestId:'wechat-checkout-shipping'},user.token);
  Object.assign(trades.get(shipmentPayment.number),{
    trade_state:'SUCCESS',transaction_id:'test-wechat-shipment',success_time:new Date().toISOString(),
  });
  const shipmentOrder = (await call(payments+'/'+shipmentPayment.number,{token:user.token})).order;
  const shipmentPath = '/admin/orders/' + shipmentOrder.id;
  await post(shipmentPath+'/wechat-shipping',{},admin,409);
  await post(shipmentPath+'/packages',shipping,admin);
  await patch(shipmentPath+'/status',{status:'shipped'},admin);
  const synced = await post(shipmentPath+'/wechat-shipping',{},admin);
  assert.ok(synced.wechatShippingSyncedAt);
  await post(shipmentPath+'/wechat-shipping',{},admin);
  assert.equal(shippingUploads,1);
  await post(shipmentPath+'/refund',{},admin,409);
});
