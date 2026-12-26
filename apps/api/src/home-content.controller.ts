import {BadRequestException, Body, ConflictException, Controller, Get, Inject, Put, UseGuards} from '@nestjs/common';
import type {Pool, PoolClient} from 'pg';
import {AdminSessionGuard} from './admin-auth';
import {uploadedImagePattern} from './product-description';
import {booleanField, integerField, inTransaction, record, textField} from './validation';

const maximumBanners = 8;

function productId(value: unknown) {
  return value === null ? null : integerField(value, '目标商品', 1);
}

function promotionInput(value: unknown) {
  const input = record(value);
  const title = textField(input.title, '宣传栏标题', 30, true).replace(/\r\n?/g, '\n');
  if (title.split('\n').length > 2) throw new BadRequestException('宣传栏标题最多两行');
  const subtitleMode = input.subtitleMode;
  if (subtitleMode !== 'shipping' && subtitleMode !== 'custom' && subtitleMode !== 'hidden') {
    throw new BadRequestException('请选择宣传栏说明类型');
  }
  return {
    enabled: booleanField(input.enabled, '宣传栏开关'),
    title,
    subtitleMode,
    subtitle: textField(input.subtitle, '宣传栏说明', 28, subtitleMode !== 'custom'),
    buttonLabel: textField(input.buttonLabel, '按钮文字', 10, true),
    productId: productId(input.productId),
  };
}

function bannerInput(value: unknown) {
  const input = record(value);
  const imageUrl = textField(input.imageUrl, '轮播图片', 255);
  if (!uploadedImagePattern.test(imageUrl)) throw new BadRequestException('请选择已上传的轮播图片');
  return {
    imageUrl,
    alt: textField(input.alt, '图片说明', 60, true),
    productId: productId(input.productId),
    enabled: booleanField(input.enabled, '轮播图片开关'),
  };
}

type HomeContent = {
  revision: number;
  promotion: ReturnType<typeof promotionInput>;
  banners: ReturnType<typeof bannerInput>[];
  shippingFeeCents: number;
  freeShippingThresholdCents: number;
  publishedIds: number[];
};

async function readHome(db: Pool | PoolClient): Promise<HomeContent> {
  const {rows: [content]} = await db.query<HomeContent>(`
    SELECT h.revision, h.promotion, h.banners,
           s.shipping_fee_cents AS "shippingFeeCents",
           s.free_shipping_threshold_cents AS "freeShippingThresholdCents",
           ARRAY(
             SELECT id FROM product WHERE published AND (
               id = (h.promotion->>'productId')::integer
               OR id IN (SELECT (banner->>'productId')::integer FROM jsonb_array_elements(h.banners) AS banner)
             )
           ) AS "publishedIds"
      FROM home_content h JOIN shop_settings s ON s.id = h.id WHERE h.id = 1
  `);
  return content;
}

@Controller()
export class HomeContentController {
  constructor(
    @Inject('DB_POOL') private readonly db: Pool,
  ) {}

  @Get('home-content')
  async publicHome() {
    const {revision, banners, promotion, publishedIds, ...shipping} = await readHome(this.db);
    const visible = (id: number | null) => id === null || publishedIds.includes(id);
    return {
      ...shipping,
      promotion: {...promotion, productId: visible(promotion.productId) ? promotion.productId : null},
      banners: banners.filter(banner => banner.enabled && visible(banner.productId))
        .map(({imageUrl, alt, productId}) => ({imageUrl, alt, productId})),
    };
  }

  @Get('admin/home-content')
  @UseGuards(AdminSessionGuard)
  async adminHome() {
    const {publishedIds, ...content} = await readHome(this.db);
    return content;
  }

  @Put('admin/home-content')
  @UseGuards(AdminSessionGuard)
  async saveHome(@Body() value: unknown) {
    const input = record(value);
    const revision = integerField(input.revision, '配置版本', 1);
    const promotion = promotionInput(input.promotion);
    if (!Array.isArray(input.banners) || input.banners.length > maximumBanners) {
      throw new BadRequestException('最多可保存 8 张轮播图片');
    }
    const banners = input.banners.map(bannerInput);
    const targets = [...new Set([promotion.productId, ...banners.map(banner => banner.productId)])]
      .filter(id => id !== null);

    return inTransaction(this.db, async client => {
      const {rowCount: found} = await client.query('SELECT id FROM product WHERE id = ANY($1::integer[])', [targets]);
      if (found !== targets.length) throw new BadRequestException('目标商品不存在，请重新选择');

      const {rowCount} = await client.query(`
        UPDATE home_content
           SET promotion = $1, banners = $2, revision = revision + 1
         WHERE id = 1 AND revision = $3
      `, [JSON.stringify(promotion), JSON.stringify(banners), revision]);
      if (!rowCount) throw new ConflictException('首页配置有更新，请重新进入页面后再编辑。');

      const {publishedIds, ...content} = await readHome(client);
      return content;
    });
  }
}
