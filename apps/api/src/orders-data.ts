import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';

export type DB = Pool | PoolClient;
export type Line = { skuId: number; quantity: number };
export type PricedLine = Line & { productName: string; skuName: string; priceCents: number };
export type Amounts = { subtotalCents: number; discountCents: number; shippingCents: number; totalCents: number };
type OwnedCoupon = { couponId: number; valueCents: number; minSpendCents: number; usable: boolean };

export {inTransaction as transaction} from './validation';

export function positiveId(input: unknown, label = '编号'): number {
  const value = typeof input === 'number' || (typeof input === 'string' && /^[1-9][0-9]*$/.test(input)) ? Number(input) : NaN;
  if (!Number.isInteger(value) || value <= 0 || value > 2147483647) {
    throw new BadRequestException(label + '无效');
  }
  return value;
}

export function parseLines(input: unknown): Line[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
    throw new BadRequestException('请提交 1 至 100 项商品');
  }
  const lines: Line[] = input.map(item => {
    if (!item || typeof item !== 'object') throw new BadRequestException('商品明细无效');
    const skuId = positiveId(item.skuId, '商品规格');
    const quantity = positiveId(item.quantity, '数量');
    if (quantity > 999) throw new BadRequestException('单项商品数量最多为 999');
    return { skuId, quantity };
  });
  if (new Set(lines.map(line => line.skuId)).size !== lines.length) {
    throw new BadRequestException('同一规格请合并数量后提交');
  }
  return lines.sort((a,b) => a.skuId - b.skuId);
}

export async function pricedLines(db: DB, lines: Line[]): Promise<PricedLine[]> {
  const { rows } = await db.query<{
    id: number; sku_name: string; product_name: string; price_cents: number; sellable: boolean;
  }>(`
    SELECT s.id, s.name sku_name, p.name product_name, s.price_cents,
           (p.published AND NOT p.frozen AND s.active) sellable
      FROM sku s JOIN product p ON p.id = s.product_id
     WHERE s.id = ANY($1::int[]) ORDER BY p.id,s.id FOR SHARE OF p,s
  `, [lines.map(line => line.skuId)]);
  const products = new Map(rows.map(row => [row.id, row]));
  return lines.map(line => {
    const sku = products.get(line.skuId);
    if (!sku?.sellable) {
      throw new ConflictException((sku?.product_name || '商品') + '已售罄或暂停销售，请更新商品明细');
    }
    return { ...line, productName: sku.product_name, skuName: sku.sku_name, priceCents: sku.price_cents };
  });
}

export async function ownedCoupon(db: DB, customerId: number, id: number | null) {
  if (id === null) return null;
  const { rows } = await db.query<OwnedCoupon>(`
    SELECT cc.id "couponId", c.value_cents "valueCents", c.min_spend_cents "minSpendCents",
           (cc.used_at IS NULL AND c.active AND c.starts_at <= now() AND c.ends_at > now()) usable
      FROM customer_coupon cc JOIN coupon c ON c.id = cc.coupon_id
     WHERE cc.id=$1 AND cc.customer_id=$2 FOR UPDATE OF cc
  `, [id, customerId]);
  return rows[0] ?? null;
}

export async function calculate(db: DB, lines: PricedLine[], coupon: OwnedCoupon | null): Promise<Amounts> {
  const subtotalCents = lines.reduce((sum,item) => sum + item.quantity * item.priceCents, 0);
  const { rows: [settings] } = await db.query('SELECT shipping_fee_cents,free_shipping_threshold_cents FROM shop_settings WHERE id=1');
  const shippingCents = subtotalCents >= settings.free_shipping_threshold_cents ? 0 : settings.shipping_fee_cents;
  if (!Number.isSafeInteger(subtotalCents) || subtotalCents + shippingCents > 2147483647) {
    throw new BadRequestException('订单金额过大');
  }
  if (coupon && (!coupon.usable || subtotalCents < coupon.minSpendCents)) {
    throw new ConflictException('优惠券不可用或未达到使用门槛');
  }
  const discountCents = coupon ? Math.min(subtotalCents,coupon.valueCents) : 0;
  return { subtotalCents, discountCents, shippingCents, totalCents: subtotalCents - discountCents + shippingCents };
}

export async function insertOrderLines(db: DB, orderId: number, lines: PricedLine[]) {
  await db.query(`
    INSERT INTO order_item(order_id,sku_id,product_name,sku_name,price_cents,quantity)
    SELECT $1,"skuId","productName","skuName","priceCents",quantity
      FROM jsonb_to_recordset($2::jsonb) AS l("skuId" int,"productName" text,"skuName" text,"priceCents" int,quantity int)
  `, [orderId, JSON.stringify(lines)]);
}

export const orderFields = `
  o.id,o.order_number "orderNumber",o.status,o.created_at "createdAt",o.paid_at "paidAt",o.address,
  o.subtotal_cents "subtotalCents",o.discount_cents "discountCents",o.shipping_cents "shippingCents",
  o.total_cents "totalCents",o.coupon_id "couponId",
  (SELECT r.status FROM order_refund r WHERE r.order_id=o.id) "refundStatus",
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'skuId',i.sku_id,'productName',i.product_name,'skuName',i.sku_name,
    'priceCents',i.price_cents,'quantity',i.quantity
  ) ORDER BY i.id) FROM order_item i WHERE i.order_id=o.id),'[]') items,
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id',p.id,'carrier',p.carrier,'trackingNumber',p.tracking_number,'shippedAt',p.shipped_at
  ) ORDER BY p.id) FROM shipment p WHERE p.order_id=o.id),'[]') packages
`;
export const adminFields = `
  , o.customer_id "customerId", c.name "customerName", c.phone "customerPhone",
  (o.wechat_transaction_id IS NOT NULL) "wechatPaid", o.wechat_shipping_synced_at "wechatShippingSyncedAt",
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'action',a.action,
    'actor',COALESCE(a.actor_account,a.actor),'actorAccount',a.actor_account,'createdAt',a.created_at,
    'before',a.before,'after',a.after) ORDER BY a.id DESC) FROM order_audit a WHERE a.order_id=o.id),'[]') audit
`;
export async function readOrder(db: DB,id: number,customer?: number) {
  const admin = customer === undefined;
  const { rows } = await db.query(`
    SELECT ${orderFields}${admin ? adminFields : ''} FROM shop_order o
    ${admin ? 'JOIN customer c ON c.id=o.customer_id' : ''}
    WHERE o.id=$1 ${admin ? '' : 'AND o.customer_id=$2'}
  `, admin ? [id] : [id,customer]);
  if (!rows.length) throw new NotFoundException('订单不存在');
  return rows[0];
}

export async function lockOrder(db: DB,id: number) {
  const { rows: [order] } = await db.query(`
    SELECT id,customer_id,status,coupon_id,paid_at,wechat_transaction_id,order_number
    FROM shop_order WHERE id=$1 FOR UPDATE
  `, [id]);
  if (!order) throw new NotFoundException('订单不存在');
  const { rows: [refund] } = await db.query('SELECT status FROM order_refund WHERE order_id=$1',[id]);
  return { ...order, refund_status: refund?.status ?? null };
}

export async function audit(db: DB,id: number,action: string,actorAccount: string,before: object,after: object) {
  await db.query('INSERT INTO order_audit(order_id,action,actor_account,before,after) VALUES ($1,$2,$3,$4,$5)',
    [id,action,actorAccount,before,after]);
}

export function dateRange(from?: string,to?: string) {
  for (const input of [from,to]) {
    if (!input) continue;
    const date = new Date(input + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0,10) !== input || input.startsWith('0000')) {
      throw new BadRequestException('日期格式为 YYYY-MM-DD');
    }
  }
  if (from && to && from > to) throw new BadRequestException('结束日期不能早于开始日期');
  return [from || null,to || null];
}
