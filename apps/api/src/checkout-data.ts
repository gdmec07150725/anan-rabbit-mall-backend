import { BadRequestException, ConflictException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { calculate, ownedCoupon, parseLines, positiveId, pricedLines, insertOrderLines } from './orders-data';

// Keep status queries and callbacks available for payments already in flight.
export function requireOrderIntake() {
  const enabled = process.env.ORDER_INTAKE_ENABLED;
  if (enabled !== '1' && (enabled !== undefined || process.env.NODE_ENV === 'production')) {
    throw new ConflictException('店铺暂时停止接单，商品仍可浏览。');
  }
}

export function parseCheckout(body: unknown) {
  if (!body || typeof body !== 'object') throw new BadRequestException('请填写订单信息');
  const data = body as Record<string, unknown>;
  return {
    items: parseLines(data.items),
    addressId: positiveId(data.addressId, '收货地址'),
    couponId: data.couponId == null ? null : positiveId(data.couponId, '优惠券'),
  };
}

export async function checkout(db: PoolClient, customerId: number, payload: ReturnType<typeof parseCheckout>) {
  const { rows: [address] } = await db.query(`
    SELECT name,phone,province,city,district,detail
      FROM address WHERE id=$1 AND customer_id=$2 FOR SHARE
  `, [payload.addressId, customerId]);
  if (!address) throw new BadRequestException('请选择有效的收货地址');
  const items = await pricedLines(db, payload.items);
  const coupon = await ownedCoupon(db, customerId, payload.couponId);
  if (payload.couponId !== null && !coupon) throw new ConflictException('优惠券不可用');
  const amounts = await calculate(db, items, coupon);
  return { items, address, ...amounts };
}

export type CheckoutSnapshot = Awaited<ReturnType<typeof checkout>>;

export function checkoutRequestId(body: unknown) {
    const { requestId } = body as Record<string, unknown>;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_:-]{8,100}$/.test(requestId)) {
      throw new BadRequestException('提交标识无效，请重试');
    }
    return requestId;
}

export async function insertOrder(
  db: PoolClient,
  data: { customerId: number; number: string; requestId: string; fingerprint: string; couponId: number | null },
  quote: CheckoutSnapshot,
  payment?: { paidAt: Date; transactionId: string | null },
) {
  const { rows: [order] } = await db.query<{ id: number }>(`
    INSERT INTO shop_order(customer_id,order_number,request_id,request_fingerprint,address,coupon_id,
      subtotal_cents,discount_cents,shipping_cents,total_cents,status,paid_at,wechat_transaction_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id
  `, [data.customerId,data.number,data.requestId,data.fingerprint,quote.address,data.couponId,
    quote.subtotalCents,quote.discountCents,quote.shippingCents,quote.totalCents,
    payment ? 'confirmed' : 'pending',payment?.paidAt ?? null,payment?.transactionId ?? null]);
  await insertOrderLines(db,order.id,quote.items);
  if (data.couponId !== null) {
    const consumed = await db.query('UPDATE customer_coupon SET used_at=now() WHERE id=$1 AND used_at IS NULL', [data.couponId]);
    if (consumed.rowCount !== 1) throw new ConflictException('优惠券已使用，请联系店主');
  }
  return order.id;
}
