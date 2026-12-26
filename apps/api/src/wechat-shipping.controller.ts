import { BadGatewayException, BadRequestException, ConflictException, Controller, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Pool } from 'pg';
import { AdminSessionGuard, type AdminRequest } from './admin-auth';
import { wechatAppRequest } from './auth';
import { audit, lockOrder, positiveId, readOrder, transaction } from './orders-data';

type Carrier = { delivery_id: string; delivery_name: string };
type Tracking = { express_company: string; tracking_no: string };
type ShippingResult = { errcode: number; order?: { shipping?: { finish_shipping_count?: number; shipping_list?: Tracking[] } } };
type ShippingLine = Tracking & { item_desc: string; contact?: { receiver_contact: string } };
export type ShippingRequest = typeof wechatAppRequest;

const aliases = new Map([
  ['顺丰','SF'], ['顺丰速运','SF'], ['京东物流','JD'], ['中通快递','ZTO'], ['圆通速递','YTO'],
  ['申通快递','STO'], ['韵达速递','YD'], ['极兔速递','JTSD'], ['邮政EMS','EMS'],
  ['中国邮政','YZPY'], ['德邦快递','DBL'], ['跨越速运','KYE'],
]);
const canonical = (name: string) => name.normalize('NFKC').replace(/\s+/g,'').toUpperCase();

function findCarrier(carriers: Carrier[], name: string) {
  const spelling = canonical(name);
  const carrier = carriers.find(item => canonical(item.delivery_name) === spelling || canonical(item.delivery_id) === spelling)
    ?? carriers.find(item => item.delivery_id === aliases.get(spelling));
  if (!carrier) throw new BadRequestException('微信物流暂未识别「' + name + '」，请核对快递公司名称或编码');
  return carrier.delivery_id;
}

const trackingKey = (entries: Tracking[]) => entries.map(entry => entry.express_company + ':' + entry.tracking_no).sort().join('\n');

@Controller('admin/orders')
@UseGuards(AdminSessionGuard)
export class WechatShippingController {
  constructor(
    @Inject('DB_POOL') private readonly pool: Pool,
    @Inject('WECHAT_SHIPPING_REQUEST') private readonly request: ShippingRequest,
  ) {}

  @Post(':id/wechat-shipping')
  async sync(@Param('id') rawId: string,@Req() admin: AdminRequest) {
    const id = positiveId(rawId,'订单编号');
    return transaction(this.pool,async db => {
      const state = await lockOrder(db,id);
      const order = await readOrder(db,id);
      if (state.status !== 'shipped' || !state.wechat_transaction_id || state.refund_status) {
        throw new ConflictException('仅已发货的微信支付订单可以同步物流');
      }
      if (order.wechatShippingSyncedAt) return order;
      const { rows: [payer] } = await db.query<{appid: string;openid: string}>(
        'SELECT appid,openid FROM checkout_payment WHERE order_id=$1',[id]);
      if (!payer || payer.appid !== process.env.WECHAT_APP_ID) {
        throw new ConflictException('小程序配置与原支付订单不一致');
      }
      const packages = order.packages as Array<{carrier: string;trackingNumber: string}>;
      if (!packages.length || packages.length > 15) throw new BadRequestException('微信物流每单支持 1 至 15 个包裹');

      const carriers = await this.request<{errcode: number; delivery_list?: Carrier[]}>(
        '/cgi-bin/express/delivery/open_msg/get_delivery_list',{});
      if (carriers.errcode !== 0 || !Array.isArray(carriers.delivery_list)) {
        throw new BadGatewayException('暂时无法取得微信物流公司列表');
      }
      const description = (order.items as Array<{productName: string;quantity: number}>)
        .map(item => item.productName + '×' + item.quantity).join('、');
      const shipping: ShippingLine[] = packages.map((parcel,index) => {
        const carrier = findCarrier(carriers.delivery_list!,parcel.carrier);
        const line: ShippingLine = {
          express_company: carrier, tracking_no: parcel.trackingNumber,
          item_desc: packages.length === 1 ? Array.from(description).slice(0,120).join('') : '商城商品包裹 ' + (index + 1),
        };
        if (carrier === 'SF') {
          const phone = String(order.address.phone).replace(/\D/g,'');
          if (phone.length < 4) throw new BadRequestException('顺丰物流需要有效的收货手机号');
          line.contact = { receiver_contact: '****' + phone.slice(-4) };
        }
        return line;
      });

      const transactionId = state.wechat_transaction_id as string;
      const previous = await this.request<ShippingResult>('/wxa/sec/order/get_order',{transaction_id:transactionId});
      if (previous.errcode !== 0) throw new BadGatewayException('无法查询微信订单物流，错误码 ' + previous.errcode);
      const remote = previous.order?.shipping;
      const matches = !!remote?.finish_shipping_count && Array.isArray(remote.shipping_list) &&
        trackingKey(remote.shipping_list) === trackingKey(shipping);
      if (!matches) {
        const result = await this.request<{errcode: number}>('/wxa/sec/order/upload_shipping_info',{
          order_key: { order_number_type: 2, transaction_id: transactionId },
          logistics_type: 1, delivery_mode: shipping.length === 1 ? 1 : 2,
          ...(shipping.length > 1 ? { is_all_delivered: true } : {}),
          shipping_list: shipping, payer: { openid: payer.openid },
          upload_time: new Date().toISOString().replace(/Z$/,'+00:00'),
        });
        if (result.errcode !== 0) throw new BadGatewayException('微信物流录入失败，错误码 ' + result.errcode);
      }
      await db.query('UPDATE shop_order SET wechat_shipping_synced_at=now() WHERE id=$1',[id]);
      await audit(db,id,'同步微信物流',admin.adminUsername,{}, { packages: order.packages });
      return readOrder(db,id);
    });
  }
}
