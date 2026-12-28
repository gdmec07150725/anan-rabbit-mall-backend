import {
  BadGatewayException, BadRequestException, Body, ConflictException, Controller, Get, Headers,
  HttpCode, Inject, NotFoundException, Param, Post, Req, ServiceUnavailableException, type RawBodyRequest,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { requireCustomer } from './auth';
import { checkout, checkoutRequestId, requireOrderIntake, insertOrder, parseCheckout, type CheckoutSnapshot } from './checkout-data';
import { readOrder, transaction } from './orders-data';
import type { WechatPayment, WechatTrade } from './wechat-payment';

export type PaymentClient = Pick<WechatPayment, 'appid' | 'mchid' | 'query' | 'close' | 'prepay' | 'payParameters' | 'readNotice' | 'refund' | 'queryRefund' | 'readRefundNotice'>;

type Payment = {
  number: string;
  customer_id: number;
  request_id: string;
  fingerprint: string;
  openid: string;
  appid: string;
  mchid: string;
  coupon_id: number | null;
  snapshot: CheckoutSnapshot;
  expires_at: Date;
  prepay_id: string | null;
  closed_at: Date | null;
  order_id: number | null;
};

const paymentWindow = 15 * 60_000;
const paymentNumber = /^AA[A-F0-9]{30}$/;

@Controller('checkout/payments')
export class CheckoutPaymentController {
  constructor(
    @Inject('DB_POOL') private readonly pool: Pool,
    @Inject('WECHAT_PAYMENT') private readonly getWechat: () => PaymentClient,
  ) {}

  private wechatFor(payment: Payment) {
    const wechat = this.getWechat();
    if (wechat.appid !== payment.appid || wechat.mchid !== payment.mchid) {
      throw new ServiceUnavailableException('支付商户配置已变更，请联系店主核对订单');
    }
    return wechat;
  }

  private async settle(db: PoolClient, payment: Payment, paidAt: Date, transactionId: string | null) {
    if (payment.order_id) return payment.order_id;
    if (payment.closed_at) throw new ConflictException('该支付单已关闭');
    const orderId = await insertOrder(db, {
      customerId: payment.customer_id, number: payment.number, requestId: payment.request_id,
      fingerprint: payment.fingerprint, couponId: payment.coupon_id,
    }, payment.snapshot, { paidAt, transactionId });
    await db.query('UPDATE checkout_payment SET order_id=$2 WHERE number=$1', [payment.number,orderId]);
    payment.order_id = orderId;
    return orderId;
  }

  private async applyTrade(db: PoolClient, payment: Payment, wechat: PaymentClient, trade: WechatTrade) {
    const paidAt = new Date(trade.success_time ?? '');
    if (trade.trade_state !== 'SUCCESS' || trade.appid !== payment.appid || trade.mchid !== payment.mchid ||
        wechat.appid !== payment.appid || wechat.mchid !== payment.mchid ||
        trade.out_trade_no !== payment.number || trade.payer?.openid !== payment.openid ||
        trade.amount?.total !== payment.snapshot.totalCents || trade.amount.currency !== 'CNY' ||
        typeof trade.transaction_id !== 'string' || !trade.transaction_id || !Number.isFinite(paidAt.getTime())) {
      throw new BadGatewayException('微信支付记录与结算信息不一致');
    }
    return this.settle(db, payment, paidAt, trade.transaction_id);
  }

  private async reconcile(db: PoolClient, payment: Payment, close: boolean) {
    if (payment.order_id || payment.closed_at) return;
    // No cashier parameters have been returned for this attempt.
    if (payment.prepay_id) {
      const wechat = this.wechatFor(payment);
      const trade = await wechat.query(payment.number);
      if (trade?.trade_state === 'SUCCESS') {
        await this.applyTrade(db, payment, wechat, trade);
        return;
      }
      if (!trade) throw new BadGatewayException('暂时无法确认原支付单状态，请重试');
      if (trade.trade_state === 'CLOSED') {
        await this.markClosed(db, payment);
        return;
      }
      if (!close) return;
      if (trade.trade_state !== 'NOTPAY' && trade.trade_state !== 'PAYERROR') {
        throw new ConflictException('上一笔支付结果仍在确认，请稍后再试');
      }
      try {
        await wechat.close(payment.number);
      } catch (error) {
        const latest = await wechat.query(payment.number);
        if (latest?.trade_state === 'SUCCESS') {
          await this.applyTrade(db, payment, wechat, latest);
          return;
        }
        if (latest?.trade_state !== 'CLOSED') throw error;
      }
    }
    if (close) await this.markClosed(db, payment);
  }

  private async markClosed(db: PoolClient, payment: Payment) {
    payment.closed_at = new Date();
    await db.query('UPDATE checkout_payment SET closed_at=$2 WHERE number=$1', [payment.number,payment.closed_at]);
  }

  @Post()
  async start(@Headers('authorization') authorization: string | undefined,@Body() body: unknown) {
    requireOrderIntake();
    const customer = await requireCustomer(this.pool,authorization);
    if (!customer.phone) throw new BadRequestException('请先绑定手机号');
    if (customer.openid.startsWith('demo:')) throw new BadRequestException('请使用真实微信账号登录后付款');
    const payload = parseCheckout(body);
    const requestId = checkoutRequestId(body);
    const expected = (body as { expectedTotalCents?: unknown }).expectedTotalCents;
    if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0) {
      throw new BadRequestException('请先确认结算金额');
    }
    const fingerprint = JSON.stringify(payload);

    const prepared = await transaction(this.pool, async db => {
      await db.query('SELECT id FROM customer WHERE id=$1 FOR UPDATE', [customer.id]);
      const { rows: [existing] } = await db.query<{ id: number; request_fingerprint: string }>(
        'SELECT id,request_fingerprint FROM shop_order WHERE customer_id=$1 AND request_id=$2', [customer.id,requestId]);
      if (existing) {
        if (existing.request_fingerprint !== fingerprint) throw new ConflictException('请重新进入结算页');
        return { orderId: existing.id };
      }
      const { rows: [active] } = await db.query<Payment>(`
        SELECT * FROM checkout_payment WHERE customer_id=$1 AND order_id IS NULL AND closed_at IS NULL FOR UPDATE
      `, [customer.id]);
      if (active) {
        const sameQuote = active.fingerprint === fingerprint && active.snapshot.totalCents === expected;
        if (sameQuote && active.expires_at.getTime() > Date.now() + 60_000) return { number: active.number };
        await this.reconcile(db, active, true);
        if (active.order_id) return { orderId: active.order_id, different: !sameQuote };
      }
      const quote = await checkout(db,customer.id,payload);
      if (quote.totalCents !== expected) return { priceChanged: true };
      const number = 'AA' + randomUUID().replaceAll('-','').slice(0,30).toUpperCase();
      if (quote.totalCents === 0) {
        const orderId = await insertOrder(db, {
          customerId: customer.id, number, requestId, fingerprint, couponId: payload.couponId,
        }, quote, { paidAt: new Date(), transactionId: null });
        return { orderId };
      }
      const { appid, mchid } = this.getWechat();
      await db.query(`
        INSERT INTO checkout_payment(number,customer_id,request_id,fingerprint,openid,appid,mchid,coupon_id,snapshot,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      `, [number,customer.id,requestId,fingerprint,customer.openid,appid,mchid,payload.couponId,quote,
        new Date(Date.now() + paymentWindow)]);
      return { number };
    });
    if (prepared.priceChanged) throw new ConflictException('订单金额有变动，请重新计算后确认');
    if (prepared.different) throw new ConflictException('上一笔订单已付款，请前往「我的订单」查看');
    if (prepared.orderId) return { order: await readOrder(this.pool,prepared.orderId,customer.id) };

    return transaction(this.pool, async db => {
      const payment = await this.lockPayment(db, prepared.number!, customer.id);
      if (payment.order_id) return { order: await readOrder(db,payment.order_id,customer.id) };
      if (payment.closed_at) throw new ConflictException('支付单已关闭，请重试');
      const wechat = this.wechatFor(payment);
      if (!payment.prepay_id) {
        payment.prepay_id = await wechat.prepay(payment.number,payment.openid,payment.snapshot.totalCents,payment.expires_at);
        await db.query('UPDATE checkout_payment SET prepay_id=$2 WHERE number=$1', [payment.number,payment.prepay_id]);
      }
      return { number: payment.number, parameters: wechat.payParameters(payment.prepay_id) };
    });
  }

  private async lockPayment(db: PoolClient, number: string, customerId?: number) {
    if (!paymentNumber.test(number)) throw new NotFoundException('支付单不存在');
    const { rows: [payment] } = await db.query<Payment>(`
      SELECT * FROM checkout_payment WHERE number=$1 AND ($2::integer IS NULL OR customer_id=$2) FOR UPDATE
    `, [number,customerId ?? null]);
    if (!payment) throw new NotFoundException('支付单不存在');
    return payment;
  }

  @Get(':number')
  async status(@Param('number') number: string,@Headers('authorization') authorization?: string) {
    const customer = await requireCustomer(this.pool,authorization);
    return transaction(this.pool, async db => {
      const payment = await this.lockPayment(db,number,customer.id);
      await this.reconcile(db,payment,payment.expires_at.getTime() <= Date.now());
      if (payment.order_id) return { status: 'paid', order: await readOrder(db,payment.order_id,customer.id) };
      return { status: payment.closed_at ? 'closed' : 'pending' };
    });
  }

  @Post('wechat-notify')
  @HttpCode(204)
  async wechatNotify(@Req() request: RawBodyRequest<Request>) {
    const wechat = this.getWechat();
    const trade = wechat.readNotice(request.headers,request.rawBody);
    await transaction(this.pool, async db => {
      const payment = await this.lockPayment(db,trade.out_trade_no);
      await this.applyTrade(db,payment,wechat,trade);
    });
  }
}
