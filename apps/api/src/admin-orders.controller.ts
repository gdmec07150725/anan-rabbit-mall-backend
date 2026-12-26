import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get,
  Inject, NotFoundException, Param, Patch, Post, Put, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { Workbook } from 'exceljs';
import type { Pool, PoolClient } from 'pg';
import { AdminSessionGuard } from './admin-auth';
import type { AdminRequest } from './admin-auth';
import {
  adminFields, audit, dateRange, lockOrder, orderFields, positiveId, readOrder, transaction,
} from './orders-data';

const statuses = new Set(['pending','confirmed','shipped','cancelled']);
const reportWindow = `
  ($1::date IS NULL OR o.created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai'))
  AND ($2::date IS NULL OR o.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai'))
`;

const statusName: Record<string,string> = {pending:'待接单',confirmed:'待发货',shipped:'已发货',cancelled:'已取消'};

function parseShipment(body: unknown) {
  if (!body || typeof body !== 'object') throw new BadRequestException('请填写包裹信息');
  const { carrier, trackingNumber, shippedAt } = body as Record<string,unknown>;
  if (typeof carrier !== 'string' || !carrier.trim() || carrier.trim().length > 60 ||
      typeof trackingNumber !== 'string' || !trackingNumber.trim() || trackingNumber.trim().length > 80 ||
      typeof shippedAt !== 'string' || !Number.isFinite(Date.parse(shippedAt))) {
    throw new BadRequestException('请填入有效的快递公司、运单号和发货时间');
  }
  return { carrier: carrier.trim(), trackingNumber: trackingNumber.trim(), shippedAt: new Date(shippedAt) };
}

@Controller('admin')
@UseGuards(AdminSessionGuard)
export class AdminOrdersController {
  constructor(
    @Inject('DB_POOL') private readonly pool: Pool,
  ) {}

  @Get('orders')
  async list(@Query() query: Record<string,string>) {
    const { from,to,status,orderNumber,phone,customerId } = query;
    if (status && !statuses.has(status)) throw new BadRequestException('订单状态无效');
    const values = [...dateRange(from,to),status || null,orderNumber?.trim() || null,phone?.trim() || null,
      customerId ? positiveId(customerId,'客户编号') : null];
    return (await this.pool.query(`
      SELECT ${orderFields}${adminFields}
        FROM shop_order o JOIN customer c ON c.id=o.customer_id
       WHERE ${reportWindow}
         AND ($3::text IS NULL OR o.status=$3)
         AND ($4::text IS NULL OR strpos(lower(o.order_number),lower($4))>0)
         AND ($5::text IS NULL OR strpos(COALESCE(c.phone,''),$5)>0 OR strpos(o.address->>'phone',$5)>0)
         AND ($6::int IS NULL OR o.customer_id=$6)
       ORDER BY o.id DESC
    `,values)).rows;
  }

  @Get('orders/:id')
  detail(@Param('id') id: string) {
    return readOrder(this.pool,positiveId(id,'订单编号'));
  }

  @Patch('orders/:id/status')
  async updateStatus(@Param('id') rawId: string,@Body() body: unknown,@Req() request: AdminRequest) {
    const id = positiveId(rawId,'订单编号');
    const status = (body as {status?:string} | null)?.status;
    if (!status || !['confirmed','shipped','cancelled'].includes(status)) {
      throw new BadRequestException('订单状态无效');
    }
    return transaction(this.pool,async db => {
      const order = await lockOrder(db,id);
      if (status === order.status) return readOrder(db,id);
      if (order.refund_status) throw new ConflictException('退款订单不能继续发货');
      if (status === 'cancelled' && order.wechat_transaction_id) throw new ConflictException('已付款订单需先处理退款');
      const { rows: [{has_package}] } = await db.query('SELECT EXISTS(SELECT 1 FROM shipment WHERE order_id=$1) has_package',[id]);
      if (status === 'confirmed' && order.status !== 'pending' ||
          status === 'shipped' && (order.status !== 'confirmed' || !has_package) ||
          status === 'cancelled' && (has_package || !['pending','confirmed'].includes(order.status))) {
        throw new ConflictException('当前订单状态不允许此操作');
      }
      await db.query('UPDATE shop_order SET status=$1 WHERE id=$2',[status,id]);
      if (status === 'cancelled' && order.coupon_id !== null) {
        await db.query('UPDATE customer_coupon SET used_at=NULL WHERE id=$1',[order.coupon_id]);
      }
      await audit(db,id,'订单状态',request.adminUsername,{status:order.status},{status});
      return readOrder(db,id);
    });
  }

  private async updatePackage(id: number, action: string, actorAccount: string, change: (db: PoolClient) => Promise<unknown>) {
    try {
      return await transaction(this.pool,async db => {
        const order = await lockOrder(db,id);
        if (order.refund_status) throw new ConflictException('退款订单不能维护包裹');
        if (!['confirmed','shipped'].includes(order.status)) throw new ConflictException('接单后才能维护包裹');
        const before = await readOrder(db,id);
        await change(db);
        await db.query('UPDATE shop_order SET wechat_shipping_synced_at=NULL WHERE id=$1',[id]);
        const after = await readOrder(db,id);
        if (order.status === 'shipped' && after.packages.length === 0) {
          await db.query("UPDATE shop_order SET status='confirmed' WHERE id=$1",[id]);
          after.status = 'confirmed';
        }
        await audit(db,id,action,actorAccount,{packages:before.packages,status:before.status},{packages:after.packages,status:after.status});
        return readOrder(db,id);
      });
    } catch (error) {
      if ((error as {code?:string}).code === '23505') throw new ConflictException('此订单已登记该运单号');
      throw error;
    }
  }

  @Post('orders/:id/packages')
  addPackage(@Param('id') rawId: string,@Body() body: unknown,@Req() request: AdminRequest) {
    const id = positiveId(rawId,'订单编号');
    const fields = parseShipment(body);
    return this.updatePackage(id,'新增包裹',request.adminUsername,db => db.query(
      'INSERT INTO shipment(order_id,carrier,tracking_number,shipped_at) VALUES ($1,$2,$3,$4)',
      [id,fields.carrier,fields.trackingNumber,fields.shippedAt]));
  }

  @Put('orders/:id/packages/:parcel')
  editPackage(@Param('id') rawId: string,
              @Param('parcel') rawParcel: string,@Body() body: unknown,@Req() request: AdminRequest) {
    const id = positiveId(rawId,'订单编号');
    const parcel = positiveId(rawParcel,'包裹编号');
    const fields = parseShipment(body);
    return this.updatePackage(id,'修改包裹',request.adminUsername,async db => {
      const result = await db.query(`
        UPDATE shipment SET carrier=$1,tracking_number=$2,shipped_at=$3 WHERE order_id=$4 AND id=$5
      `,[fields.carrier,fields.trackingNumber,fields.shippedAt,id,parcel]);
      if (!result.rowCount) throw new NotFoundException('包裹不存在');
    });
  }

  @Delete('orders/:id/packages/:parcel')
  deletePackage(@Param('id') rawId: string,@Param('parcel') rawParcel: string,@Req() request: AdminRequest) {
    const id = positiveId(rawId,'订单编号');
    const parcel = positiveId(rawParcel,'包裹编号');
    return this.updatePackage(id,'删除包裹',request.adminUsername,async db => {
      const result = await db.query('DELETE FROM shipment WHERE order_id=$1 AND id=$2',[id,parcel]);
      if (!result.rowCount) throw new NotFoundException('包裹不存在');
    });
  }

  private async report(from?: string,to?: string) {
    const { rows } = await this.pool.query<{
      date:string; orderNumber:string; localTime:string; status:string; totalCents:number;
    }>(`
      SELECT to_char(o.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') date,
             to_char(o.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') "localTime",
             o.order_number "orderNumber",o.status,o.total_cents "totalCents"
        FROM shop_order o WHERE ${reportWindow} ORDER BY o.created_at DESC,o.id DESC
    `,dateRange(from,to));
    const daily = new Map<string,{date:string;orderCount:number;totalCents:number}>();
    const summary = {orderCount:0,totalCents:0};
    for (const order of rows) {
      if (order.status === 'cancelled') continue;
      const day = daily.get(order.date) ?? {date:order.date,orderCount:0,totalCents:0};
      day.orderCount++;
      day.totalCents += order.totalCents;
      daily.set(day.date,day);
      summary.orderCount++;
      summary.totalCents += order.totalCents;
    }
    return {summary,days:[...daily.values()],rows};
  }

  @Get('reports')
  async overview(@Query('from') from?: string,@Query('to') to?: string) {
    const {summary,days} = await this.report(from,to);
    return {summary,days};
  }

  @Get('reports.xlsx')
  async excel(@Res() response: Response,
              @Query('from') from?: string,@Query('to') to?: string) {
    const {summary,days,rows} = await this.report(from,to);
    const book = new Workbook();
    const totals = book.addWorksheet('汇总');
    const detail = book.addWorksheet('明细');
    totals.addRow(['下单日期','订单量','订单金额（元）']);
    totals.addRow(['合计',summary.orderCount,summary.totalCents / 100]);
    for (const day of days) totals.addRow([day.date,day.orderCount,day.totalCents / 100]);
    detail.addRow(['订单号','下单时间（北京时间）','订单状态','订单金额（元）']);
    for (const row of rows) detail.addRow([row.orderNumber,row.localTime,statusName[row.status],row.totalCents / 100]);
    totals.getColumn(3).numFmt = '0.00';
    detail.getColumn(4).numFmt = '0.00';
    for (const sheet of [totals,detail]) {
      sheet.getRow(1).font = {bold:true};
      sheet.columns.forEach(column => { column.width = 27; });
    }
    const data = await book.xlsx.writeBuffer();
    response.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .attachment('anan-orders.xlsx').send(Buffer.from(data));
  }
}
