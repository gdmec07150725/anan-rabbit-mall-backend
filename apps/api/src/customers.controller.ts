import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Headers, HttpCode,
  Inject, NotFoundException, Param, Post, Put, Query, Req,
  UseGuards,
} from '@nestjs/common';
import type {Pool} from 'pg';
import {
  defaultWechatName, demoEnabled, issueCustomerSession, requireCustomer, verifiedWechatPhone, wechatOpenid,
} from './auth';
import {AdminSessionGuard} from './admin-auth';
import {adminFields, orderFields} from './orders-data';
import {booleanField, databaseError, integerField, inTransaction, parseId, record, textField} from './validation';

const addressFields = 'id, name, phone, province, city, district, detail, is_default AS "isDefault"';
const customerFields = 'c.id, c.name, c.phone, c.group_id AS "groupId", g.name AS "groupName", c.created_at AS "createdAt"';
const couponFields = 'c.name, c.value_cents AS "valueCents", c.min_spend_cents AS "minSpendCents", c.starts_at AS "startsAt", c.ends_at AS "endsAt"';
const claimedCount = '(SELECT count(*)::integer FROM customer_coupon cc WHERE cc.coupon_id = c.id)';
const adminCouponFields = `c.id, c.group_id AS "groupId", ${couponFields}, c.quantity, c.active, ${claimedCount} AS "claimedCount"`;

function timestamp(value: unknown, field: string): string {
  const input = textField(value, field, 40);
  const date = new Date(input);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(input) ||
      !Number.isFinite(date.getTime()) || input.startsWith('0000')) {
    throw new BadRequestException(field + ' 必须是含时区的日期时间');
  }
  const calendarDate = input.slice(0, 10);
  if (new Date(calendarDate + 'T00:00:00Z').toISOString().slice(0, 10) !== calendarDate ||
      Number(input.slice(11, 13)) > 23) {
    throw new BadRequestException(field + ' 日期时间不合法');
  }
  return date.toISOString();
}

function addressInput(value: unknown) {
  const address = record(value);
  const phone = address.phone;
  if (typeof phone !== 'string' || !/^\d{11}$/.test(phone)) {
    throw new BadRequestException('收货联系电话必须为11位数字。');
  }
  return {
    name: textField(address.name, '收货人姓名', 80),
    phone,
    province: textField(address.province, '省份', 60),
    city: textField(address.city, '城市', 60),
    district: textField(address.district, '区县', 60, true),
    detail: textField(address.detail, '详细地址', 240),
    isDefault: booleanField(address.isDefault, 'isDefault'),
  };
}

@Controller()
export class CustomersController {
  constructor(
    @Inject('DB_POOL') private readonly pool: Pool,
  ) {}

  @Post('auth/wechat')
  async loginWechat(@Body() body: unknown) {
    const code = textField(record(body).code, '微信登录凭证', 256);
    return issueCustomerSession(this.pool, await wechatOpenid(code), defaultWechatName);
  }

  @Post('auth/demo')
  loginDemo(
    @Req() request: {socket: {remoteAddress?: string}},
    @Body() value: unknown,
  ) {
    const remote = request.socket.remoteAddress;
    if (!demoEnabled() || !remote || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
      throw new NotFoundException();
    }
    const body = value === undefined ? {} : record(value);
    const name = body.name === undefined ? '演示顾客' : textField(body.name, '顾客姓名', 80);
    return issueCustomerSession(this.pool, 'demo:' + name, name);
  }

  @Get('me')
  async me(@Headers('authorization') authorization: string | undefined) {
    const {id, name, phone} = await requireCustomer(this.pool, authorization);
    return {id, name, phone};
  }

  @Post('me/nickname')
  @HttpCode(200)
  async setInitialNickname(@Headers('authorization') authorization: string | undefined, @Body() value: unknown) {
    const {id} = await requireCustomer(this.pool, authorization);
    const name = textField(record(value).name, '微信昵称', 80);
    const {rows: [user]} = await this.pool.query(`
      UPDATE customer SET name = $1, nickname_set = true
       WHERE id = $2 AND name = $3 AND NOT nickname_set AND openid NOT LIKE 'demo:%'
      RETURNING id, name, phone
    `, [name, id, defaultWechatName]);
    return user ?? await this.me(authorization);
  }

  @Post('me/phone')
  @HttpCode(200)
  async bindPhone(@Headers('authorization') authorization: string | undefined, @Body() value: unknown) {
    const {id} = await requireCustomer(this.pool, authorization);
    const code = textField(record(value).code, '手机号授权凭证', 256);
    if (code.startsWith('demo:')) {
      if (!demoEnabled() || !/^demo:1[0-9]{10}$/.test(code)) throw new BadRequestException('手机号授权凭证不合法');
      const {rows: [user]} = await this.pool.query(`
        UPDATE customer SET phone = $1 WHERE id = $2 AND openid LIKE 'demo:%' RETURNING id, name, phone
      `, [code.slice(5), id]);
      if (!user) throw new BadRequestException('手机号授权凭证不合法');
      return user;
    }
    const phone = await verifiedWechatPhone(code);
    const {rows: [user]} = await this.pool.query(`
      UPDATE customer SET phone = $1 WHERE id = $2 RETURNING id, name, phone
    `, [phone, id]);
    return user;
  }

  @Get('addresses')
  async listAddresses(@Headers('authorization') authorization: string | undefined) {
    const {id} = await requireCustomer(this.pool, authorization);
    const {rows} = await this.pool.query(`
      SELECT ${addressFields} FROM address WHERE customer_id = $1 ORDER BY is_default DESC, id DESC
    `, [id]);
    return rows;
  }

  @Post('addresses')
  async createAddress(@Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
    const customer = await requireCustomer(this.pool, authorization);
    return this.saveAddress(customer.id, null, body);
  }

  @Put('addresses/:id')
  async updateAddress(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') rawId: string,
    @Body() body: unknown,
  ) {
    const customer = await requireCustomer(this.pool, authorization);
    return this.saveAddress(customer.id, parseId(rawId, '地址编号'), body);
  }

  private saveAddress(customerId: number, addressId: number | null, input: unknown) {
    const address = addressInput(input);
    const fields = [address.name, address.phone, address.province, address.city, address.district, address.detail, address.isDefault];
    return inTransaction(this.pool, async client => {
      await client.query('SELECT id FROM customer WHERE id = $1 FOR UPDATE', [customerId]);
      if (address.isDefault) await client.query('UPDATE address SET is_default = false WHERE customer_id = $1 AND is_default', [customerId]);
      const {rows: [saved]} = addressId === null
        ? await client.query(`
          INSERT INTO address(name, phone, province, city, district, detail, is_default, customer_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${addressFields}
        `, [...fields, customerId])
        : await client.query(`
          UPDATE address SET name=$1, phone=$2, province=$3, city=$4, district=$5, detail=$6, is_default=$7
           WHERE customer_id = $8 AND id = $9 RETURNING ${addressFields}
        `, [...fields, customerId, addressId]);
      if (!saved) throw new NotFoundException('地址不存在');
      return saved;
    });
  }

  @Delete('addresses/:id')
  @HttpCode(204)
  async removeAddress(@Headers('authorization') authorization: string | undefined, @Param('id') rawId: string) {
    const customer = await requireCustomer(this.pool, authorization);
    const id = parseId(rawId, '地址编号');
    await inTransaction(this.pool, async client => {
      await client.query('SELECT id FROM customer WHERE id = $1 FOR UPDATE', [customer.id]);
      const result = await client.query('DELETE FROM address WHERE customer_id = $1 AND id = $2', [customer.id, id]);
      if (!result.rowCount) throw new NotFoundException('地址不存在');
    });
  }

  @Get('coupons')
  async customerCoupons(@Headers('authorization') authorization: string | undefined) {
    const customer = await requireCustomer(this.pool, authorization);
    const {rows} = await this.pool.query(`
      SELECT c.id, ${couponFields}, 'available' AS bucket, NULL::text AS status
        FROM coupon c JOIN customer p ON p.id = $1 AND p.group_id = c.group_id
       WHERE c.active AND c.starts_at <= now() AND c.ends_at > now() AND ${claimedCount} < c.quantity
         AND NOT EXISTS (SELECT 1 FROM customer_coupon cc WHERE cc.coupon_id = c.id AND cc.customer_id = p.id)
      UNION ALL
      SELECT cc.id, ${couponFields}, 'claimed' AS bucket,
             CASE WHEN cc.used_at IS NOT NULL THEN 'used'
                  WHEN c.active AND c.starts_at <= now() AND c.ends_at > now() THEN 'available'
                  ELSE 'expired' END AS status
        FROM customer_coupon cc JOIN coupon c ON c.id = cc.coupon_id WHERE cc.customer_id = $1
      ORDER BY "startsAt" DESC, id
    `, [customer.id]);
    return {
      available: rows.filter(row => row.bucket === 'available').map(({bucket, status, ...coupon}) => coupon),
      claimed: rows.filter(row => row.bucket === 'claimed').map(({bucket, ...coupon}) => coupon),
    };
  }

  @Post('coupons/:id/claim')
  async claimCoupon(@Headers('authorization') authorization: string | undefined, @Param('id') rawId: string) {
    const customer = await requireCustomer(this.pool, authorization);
    const id = parseId(rawId, '优惠券编号');
    return inTransaction(this.pool, async client => {
      const {rows: [identity]} = await client.query(
        'SELECT group_id FROM customer WHERE id = $1 FOR UPDATE', [customer.id],
      );
      const {rows: [existing]} = await client.query(
        'SELECT id FROM customer_coupon WHERE coupon_id = $1 AND customer_id = $2', [id, customer.id],
      );
      if (existing) return existing;

      await client.query('SELECT id FROM coupon WHERE id = $1 FOR UPDATE', [id]);
      const {rows: [coupon]} = await client.query(`
        SELECT c.id, c.quantity, ${claimedCount} AS claims
          FROM coupon c WHERE c.id = $1 AND c.group_id = $2 AND c.active
           AND c.starts_at <= clock_timestamp() AND c.ends_at > clock_timestamp()
      `, [id, identity?.group_id]);
      if (!coupon) throw new NotFoundException('优惠券不可领取');
      if (coupon.claims >= coupon.quantity) throw new ConflictException('优惠券已领完');
      const {rows: [claimed]} = await client.query(`
        INSERT INTO customer_coupon(coupon_id, customer_id) VALUES ($1, $2) RETURNING id
      `, [id, customer.id]);
      return claimed;
    });
  }

  @Get('admin/groups')
  @UseGuards(AdminSessionGuard)
  async groups() {
    const {rows} = await this.pool.query('SELECT id, name FROM customer_group ORDER BY id');
    return rows;
  }

  @Post('admin/groups')
  @UseGuards(AdminSessionGuard)
  createGroup(@Body() body: unknown) {
    return this.saveGroup(null, body);
  }

  @Put('admin/groups/:id')
  @UseGuards(AdminSessionGuard)
  updateGroup(
    @Param('id') rawId: string,
    @Body() body: unknown,
  ) {
    return this.saveGroup(parseId(rawId, '分组编号'), body);
  }

  private async saveGroup(id: number | null, value: unknown) {
    const name = textField(record(value).name, '分组名称', 100);
    try {
      const {rows: [group]} = id === null
        ? await this.pool.query('INSERT INTO customer_group(name) VALUES ($1) RETURNING id, name', [name])
        : await this.pool.query('UPDATE customer_group SET name = $1 WHERE id = $2 RETURNING id, name', [name, id]);
      if (!group) throw new NotFoundException('分组不存在');
      return group;
    } catch (error) {
      if (databaseError(error, '23505')) throw new ConflictException('分组名称已存在');
      throw error;
    }
  }

  @Get('admin/customers')
  @UseGuards(AdminSessionGuard)
  async customers(
    @Query('phone') rawPhone: unknown,
    @Query('groupId') rawGroupId: unknown,
    @Query('q') rawSearch: unknown,
  ) {
    const phone = rawPhone === undefined ? '' : textField(rawPhone, '电话号码', 32, true);
    const groupId = rawGroupId === undefined || rawGroupId === '' ? null : parseId(rawGroupId, '分组编号');
    const keyword = rawSearch === undefined ? '' : textField(rawSearch, '搜索内容', 120, true);
    const {rows} = await this.pool.query(`
      SELECT ${customerFields} FROM customer c LEFT JOIN customer_group g ON g.id = c.group_id
       WHERE ($1::text = '' OR strpos(c.phone, $1) > 0)
         AND ($2::integer IS NULL OR c.group_id = $2)
         AND ($3::text = '' OR EXISTS (
           SELECT 1 FROM address a WHERE a.customer_id = c.id AND strpos(lower(a.name), lower($3)) > 0
         ) OR EXISTS (
           SELECT 1 FROM shop_order o
            WHERE o.customer_id = c.id AND (
              strpos(lower(o.address->>'name'), lower($3)) > 0
              OR EXISTS (SELECT 1 FROM order_item i WHERE i.order_id = o.id AND strpos(lower(i.product_name), lower($3)) > 0)
              OR EXISTS (SELECT 1 FROM shipment s WHERE s.order_id = o.id AND strpos(lower(s.tracking_number), lower($3)) > 0)
            )
         ))
       ORDER BY c.created_at DESC, c.id DESC
    `, [phone, groupId, keyword]);
    return rows;
  }

  @Get('admin/customers/:id')
  @UseGuards(AdminSessionGuard)
  async customerDetail(@Param('id') rawId: string) {
    const id = parseId(rawId, '顾客编号');
    const {rows: [customer]} = await this.pool.query(`
      SELECT ${customerFields} FROM customer c LEFT JOIN customer_group g ON g.id = c.group_id WHERE c.id = $1
    `, [id]);
    if (!customer) throw new NotFoundException('顾客不存在');
    const {rows: orders} = await this.pool.query(`
      SELECT ${orderFields}${adminFields} FROM shop_order o JOIN customer c ON c.id = o.customer_id
       WHERE o.customer_id = $1 ORDER BY o.created_at DESC, o.id DESC
    `, [id]);
    return {...customer, orders};
  }

  @Put('admin/customers/:id/group')
  @UseGuards(AdminSessionGuard)
  async setCustomerGroup(
    @Param('id') rawId: string,
    @Body() value: unknown,
  ) {
    const id = parseId(rawId, '顾客编号');
    const body = record(value);
    const groupId = body.groupId === null ? null : integerField(body.groupId, '分组编号', 1);
    try {
      const {rows: [customer]} = await this.pool.query(`
        WITH changed AS (UPDATE customer SET group_id = $1 WHERE id = $2 RETURNING *)
        SELECT ${customerFields} FROM changed c LEFT JOIN customer_group g ON g.id = c.group_id
      `, [groupId, id]);
      if (!customer) throw new NotFoundException('顾客不存在');
      return customer;
    } catch (error) {
      if (databaseError(error, '23503')) throw new BadRequestException('分组不存在');
      throw error;
    }
  }

  @Get('admin/coupons')
  @UseGuards(AdminSessionGuard)
  async adminCoupons() {
    const {rows} = await this.pool.query(`SELECT ${adminCouponFields} FROM coupon c ORDER BY c.starts_at DESC, c.id DESC`);
    return rows;
  }

  @Post('admin/coupons')
  @UseGuards(AdminSessionGuard)
  createCoupon(@Body() value: unknown) {
    return this.saveCoupon(null, value);
  }

  @Put('admin/coupons/:id')
  @UseGuards(AdminSessionGuard)
  updateCoupon(
    @Param('id') rawId: string,
    @Body() value: unknown,
  ) {
    return this.saveCoupon(parseId(rawId, '优惠券编号'), value);
  }

  private async saveCoupon(id: number | null, value: unknown) {
    const coupon = record(value);
    const startsAt = timestamp(coupon.startsAt, '开始时间');
    const endsAt = timestamp(coupon.endsAt, '结束时间');
    if (endsAt <= startsAt) throw new BadRequestException('结束时间须晚于开始时间');
    const quantity = integerField(coupon.quantity, '发放数量');
    const fields = [
      integerField(coupon.groupId, '分组编号', 1), textField(coupon.name, '优惠券名称', 100),
      integerField(coupon.valueCents, '抵扣金额', 1), integerField(coupon.minSpendCents, '使用门槛'),
      startsAt, endsAt, quantity, booleanField(coupon.active, 'active'),
    ];
    try {
      return await inTransaction(this.pool, async client => {
        if (id === null) {
          const {rows: [created]} = await client.query(
            `INSERT INTO coupon(group_id, name, value_cents, min_spend_cents, starts_at, ends_at, quantity, active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`, fields,
          );
          id = created.id;
        } else {
          const locked = await client.query('SELECT id FROM coupon WHERE id = $1 FOR UPDATE', [id]);
          if (!locked.rowCount) throw new NotFoundException('优惠券不存在');
          const {rowCount} = await client.query(`
            UPDATE coupon c SET group_id = $1, name = $2, value_cents = $3, min_spend_cents = $4,
                                starts_at = $5, ends_at = $6, quantity = $7, active = $8
             WHERE c.id = $9 AND ${claimedCount} <= $7
          `, [...fields, id]);
          if (!rowCount) throw new ConflictException('发放数量不能少于已领取张数');
        }
        const {rows: [saved]} = await client.query(`SELECT ${adminCouponFields} FROM coupon c WHERE c.id = $1`, [id]);
        return saved;
      });
    } catch (error) {
      if (databaseError(error, '23503')) throw new BadRequestException('分组不存在');
      throw error;
    }
  }
}
