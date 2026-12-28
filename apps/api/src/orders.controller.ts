import {
  BadRequestException, Body, ConflictException, Controller, Get, Headers, Inject,
  Param, Post,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { demoEnabled, requireCustomer } from './auth';
import { checkout, checkoutRequestId, requireOrderIntake, insertOrder, parseCheckout } from './checkout-data';
import { orderFields, positiveId, readOrder, transaction } from './orders-data';

@Controller('orders')
export class OrdersController {
  constructor(@Inject('DB_POOL') private readonly pool: Pool) {}

  @Get()
  async list(@Headers('authorization') authorization?: string) {
    const customer = await requireCustomer(this.pool,authorization);
    return (await this.pool.query(
      `SELECT ${orderFields} FROM shop_order o WHERE o.customer_id=$1 ORDER BY o.id DESC`, [customer.id],
    )).rows;
  }

  @Get(':id')
  async detail(@Param('id') id: string,@Headers('authorization') authorization?: string) {
    const customer = await requireCustomer(this.pool,authorization);
    return readOrder(this.pool,positiveId(id,'订单编号'),customer.id);
  }

  @Post('quote')
  async quote(@Headers('authorization') authorization: string | undefined,@Body() body: unknown) {
    requireOrderIntake();
    const customer = await requireCustomer(this.pool,authorization);
    const payload = parseCheckout(body);
    return transaction(this.pool, async db => {
      const { address: _address, ...quote } = await checkout(db,customer.id,payload);
      return quote;
    });
  }

  @Post()
  async create(@Headers('authorization') authorization: string | undefined,@Body() body: unknown) {
    requireOrderIntake();
    const customer = await requireCustomer(this.pool,authorization);
    if (!customer.phone) throw new BadRequestException('请先绑定手机号');
    const payload = parseCheckout(body);
    if (!demoEnabled() || !customer.openid.startsWith('demo:')) {
      throw new ConflictException('请更新小程序后使用微信支付');
    }
    const requestId = checkoutRequestId(body);
    const fingerprint = JSON.stringify(payload);
    return transaction(this.pool, async db => {
      await db.query('SELECT id FROM customer WHERE id=$1 FOR UPDATE', [customer.id]);
      const { rows: [existing] } = await db.query(`
        SELECT id,request_fingerprint FROM shop_order WHERE customer_id=$1 AND request_id=$2
      `, [customer.id,requestId]);
      if (existing) {
        if (existing.request_fingerprint !== fingerprint) throw new ConflictException('提交标识已被其他订单使用');
        return readOrder(db,existing.id,customer.id);
      }

      const quote = await checkout(db,customer.id,payload);
      const orderNumber = 'AA' + randomUUID().replaceAll('-','').slice(0,20).toUpperCase();
      const id = await insertOrder(db, {
        customerId: customer.id, number: orderNumber, requestId, fingerprint, couponId: payload.couponId,
      }, quote);
      return readOrder(db,id,customer.id);
    });
  }
}
