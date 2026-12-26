import {
  BadGatewayException, ConflictException, Controller, Get, HttpCode, Inject, NotFoundException, Param,
  Post, Req, UseGuards, type RawBodyRequest,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import type { Request } from 'express';
import { AdminSessionGuard, type AdminRequest } from './admin-auth';
import { audit, lockOrder, positiveId, readOrder, transaction } from './orders-data';
import type { PaymentClient } from './checkout-payment.controller';
import type { WechatRefund } from './wechat-payment';

type RefundStatus = 'requesting' | 'processing' | 'success' | 'closed' | 'abnormal';
type Refund = {
  order_id: number;
  number: string;
  status: RefundStatus;
  requested_by: string;
  appid: string;
  mchid: string;
  order_number: string;
  wechat_transaction_id: string;
  total_cents: number;
  coupon_id: number | null;
};

const finalStatus = new Set<RefundStatus>(['success','closed','abnormal']);
const statusLabels: Record<string,RefundStatus> = {
  SUCCESS:'success', CLOSED:'closed', PROCESSING:'processing', ABNORMAL:'abnormal',
};

@Controller()
export class OrderRefundController {
  constructor(
    @Inject('DB_POOL') private readonly pool: Pool,
    @Inject('WECHAT_PAYMENT') private readonly getPayment: () => PaymentClient,
  ) {}

  private async load(db: PoolClient, id: number) {
    const { rows: [refund] } = await db.query<Refund>(`
      SELECT r.*, p.appid,p.mchid,o.order_number,o.wechat_transaction_id,o.total_cents,o.coupon_id
      FROM order_refund r JOIN shop_order o ON o.id=r.order_id
      JOIN checkout_payment p ON p.order_id=o.id WHERE r.order_id=$1
    `,[id]);
    if (!refund) throw new NotFoundException('退款记录不存在');
    return refund;
  }

  private merchant(refund: Refund) {
    const payment = this.getPayment();
    if (refund.mchid !== payment.mchid || refund.appid !== payment.appid) {
      throw new ConflictException('支付商户配置与原订单不一致');
    }
    return payment;
  }

  private async apply(db: PoolClient, refund: Refund, result: WechatRefund) {
    const status = statusLabels[result.status];
    if (!status || result.out_refund_no !== refund.number || result.out_trade_no !== refund.order_number ||
        result.transaction_id !== refund.wechat_transaction_id || result.amount?.total !== refund.total_cents ||
        result.amount.refund !== refund.total_cents) {
      throw new BadGatewayException('微信退款结果与原订单不一致');
    }
    if (refund.status === status || refund.status === 'success' ||
        (status === 'processing' && finalStatus.has(refund.status))) return;
    await db.query('UPDATE order_refund SET status=$2,updated_at=now() WHERE order_id=$1',[refund.order_id,status]);
    if (status === 'success') {
      await db.query("UPDATE shop_order SET status='cancelled' WHERE id=$1",[refund.order_id]);
      if (refund.coupon_id !== null) {
        await db.query('UPDATE customer_coupon SET used_at=NULL WHERE id=$1',[refund.coupon_id]);
      }
    }
    await audit(db,refund.order_id,'微信退款状态',refund.requested_by,
      { refundStatus: refund.status },{ refundStatus: status });
  }

  @Post('admin/orders/:id/refund')
  @UseGuards(AdminSessionGuard)
  async requestRefund(@Param('id') rawId: string,@Req() request: AdminRequest) {
    const id = positiveId(rawId,'订单编号');
    const created = await transaction(this.pool,async db => {
      const order = await lockOrder(db,id);
      if (order.refund_status) return false;
      const { rows: [parcel] } = await db.query('SELECT id FROM shipment WHERE order_id=$1 LIMIT 1',[id]);
      if (!order.wechat_transaction_id || order.status !== 'confirmed' || parcel) {
        throw new ConflictException('仅可对已微信付款且还未登记包裹的订单发起退款');
      }
      this.getPayment();
      await db.query(`
        INSERT INTO order_refund(order_id,number,status,requested_by) VALUES ($1,$2,'requesting',$3)
      `,[id,'REFUND-' + order.order_number,request.adminUsername]);
      await audit(db,id,'申请微信退款',request.adminUsername,{}, { refundStatus: 'requesting' });
      return true;
    });
    return transaction(this.pool,async db => {
      await lockOrder(db,id);
      const refund = await this.load(db,id);
      if (!finalStatus.has(refund.status)) {
        const payment = this.merchant(refund);
        const previous = created && refund.status === 'requesting' ? null : await payment.queryRefund(refund.number);
        if (!previous && refund.status !== 'requesting') throw new BadGatewayException('暂时无法确认退款状态');
        const result = previous ?? await payment.refund(refund.number,refund.wechat_transaction_id,refund.total_cents);
        await this.apply(db,refund,result);
      }
      return readOrder(db,id);
    });
  }

  @Get('admin/orders/:id/refund')
  @UseGuards(AdminSessionGuard)
  async refundStatus(@Param('id') rawId: string) {
    const id = positiveId(rawId,'订单编号');
    return transaction(this.pool,async db => {
      await lockOrder(db,id);
      const refund = await this.load(db,id);
      if (refund.status !== 'success') {
        const result = await this.merchant(refund).queryRefund(refund.number);
        if (result) await this.apply(db,refund,result);
      }
      return readOrder(db,id);
    });
  }

  @Post('checkout/payments/wechat-notify/refund')
  @HttpCode(204)
  async notify(@Req() request: RawBodyRequest<Request>) {
    const payment = this.getPayment();
    const result = payment.readRefundNotice(request.headers,request.rawBody);
    await transaction(this.pool,async db => {
      const { rows: [row] } = await db.query<{order_id: number}>(
        'SELECT order_id FROM order_refund WHERE number=$1',[result.out_refund_no]);
      if (!row) throw new NotFoundException('退款记录不存在');
      await lockOrder(db,row.order_id);
      const refund = await this.load(db,row.order_id);
      if (result.mchid !== refund.mchid || payment.appid !== refund.appid || payment.mchid !== refund.mchid) {
        throw new ConflictException('退款通知商户信息与原订单不一致');
      }
      await this.apply(db,refund,result);
    });
  }
}
