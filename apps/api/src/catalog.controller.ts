import {
  BadRequestException, Body, ConflictException, Controller, Delete,
  Get, Header, Headers, HttpCode, Inject, NotFoundException,
  Param, Patch, Post, Put, Query, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import {FileInterceptor} from '@nestjs/platform-express';
import {randomUUID} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import type {Pool} from 'pg';
import {AdminAuth, AdminSessionGuard} from './admin-auth';
import {descriptionNodes, legacyDescriptionHtml, normaliseDescription, uploadedImagePattern} from './product-description';
import {booleanField, databaseError, integerField, inTransaction, parseId, record, textField} from './validation';

const categoryFields = 'id, name, sort_order AS "sortOrder"';
const settingFields = 'shipping_fee_cents AS "shippingFeeCents", free_shipping_threshold_cents AS "freeShippingThresholdCents"';

export function uploadDirectory() {
  return resolve(process.env.UPLOAD_DIR || '.data/uploads');
}

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function imageExtension(data: Buffer): string {
  if (data.length >= 33 && data.subarray(0, 8).equals(pngSignature) &&
      data.readUInt32BE(8) === 13 && data.toString('ascii', 12, 16) === 'IHDR') return 'png';
  if (data.length >= 16 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff &&
      data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9) return 'jpg';
  if (data.length >= 20 && data.toString('ascii', 0, 4) === 'RIFF' &&
      data.toString('ascii', 8, 12) === 'WEBP' && data.readUInt32LE(4) === data.length - 8 &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('ascii', 12, 16))) return 'webp';
  throw new BadRequestException('请选择 JPEG、PNG 或 WebP 图片');
}

function productImageUrl(value: unknown): string {
  const imageUrl = textField(value, 'imageUrl', 2048, true);
  if (!imageUrl || uploadedImagePattern.test(imageUrl)) return imageUrl;
  try {
    const parsed = new URL(imageUrl);
    if (['http:', 'https:'].includes(parsed.protocol) && parsed.hostname && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch {
    // The validation error below also covers unsupported schemes.
  }
  throw new BadRequestException('图片地址必须是上传地址或 HTTP(S) 链接');
}

function productGallery(body: Record<string, unknown>) {
  if (body.imageUrls === undefined) {
    const imageUrl = productImageUrl(body.imageUrl);
    // Legacy clients edit just the cover. Clearing it clears the entire gallery.
    return { imageUrl, extraImages: imageUrl ? null : [] };
  }
  if (!Array.isArray(body.imageUrls) || body.imageUrls.length > 9) {
    throw new BadRequestException('商品图片最多 9 张');
  }
  const urls = body.imageUrls.map(productImageUrl);
  if (urls.includes('') || new Set(urls).size !== urls.length) {
    throw new BadRequestException('商品图片链接不能为空或重复');
  }
  return { imageUrl: urls[0] ?? '', extraImages: urls.slice(1) };
}

function descriptionBlocks(value: unknown) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > 30) {
    throw new BadRequestException('商品详情最多添加 30 段内容');
  }
  let length = 0;
  return value.map((input: unknown) => {
    const block = record(input);
    if (block.type === 'heading' || block.type === 'text') {
      const text = textField(block.text, '详情文字', block.type === 'heading' ? 120 : 10000);
      length += text.length;
      if (length > 10000) throw new BadRequestException('商品详情文字合计最多 10000 字');
      return { type: block.type, text } as const;
    }
    if (block.type === 'image') {
      const url = textField(block.url, '详情图片', 255);
      if (!uploadedImagePattern.test(url)) throw new BadRequestException('请上传详情图片');
      const alt = textField(block.alt ?? '', '图片说明', 120, true);
      return { type: block.type, url, ...(alt ? { alt } : {}) } as const;
    }
    throw new BadRequestException('不支持的商品详情内容');
  });
}

function productInput(value: unknown, id: number | null) {
  const body = record(value);
  const published = booleanField(body.published, 'published');
  if (!Array.isArray(body.skus) || body.skus.length > 100 || (published && !body.skus.length)) {
    throw new BadRequestException('商品最多可设置 100 个规格，上架商品至少需要一个规格');
  }
  const skus = body.skus.map((value: unknown) => {
    const sku = record(value);
    const skuId = sku.id === undefined ? null : integerField(sku.id, '规格编号', 1);
    if (!id && skuId !== null) throw new BadRequestException('新增规格无需填写编号');
    return {id: skuId, name: textField(sku.name, '规格名称', 100), priceCents: integerField(sku.priceCents, '规格价格')};
  });
  const skuIds = skus.flatMap(sku => sku.id === null ? [] : [sku.id]);
  if (new Set(skus.map(sku => sku.name)).size !== skus.length || new Set(skuIds).size !== skuIds.length) {
    throw new BadRequestException('规格名称和编号不能重复');
  }
  if (body.descriptionBlocks !== undefined && body.descriptionHtml !== undefined) {
    throw new BadRequestException('请使用一种商品详情格式');
  }
  const rich = body.descriptionHtml === undefined ? null : normaliseDescription(body.descriptionHtml);
  const blocks = descriptionBlocks(body.descriptionBlocks);
  const description = rich?.summary ?? (blocks === null
    ? textField(body.description, '商品描述', 10000, true)
    : blocks.find(block => block.type === 'text')?.text || blocks.find(block => block.type === 'heading')?.text || '');
  return {
    name: textField(body.name, '商品名称', 100),
    description,
    blocks: rich ? '[]' : blocks === null ? null : JSON.stringify(blocks),
    html: rich?.html ?? null,
    ...productGallery(body),
    categoryId: body.categoryId === null ? null : integerField(body.categoryId, '分类编号', 1),
    published,
    homeOrder: integerField(body.homeOrder, '首页排序', -2147483648),
    categoryOrder: integerField(body.categoryOrder, '分类排序', -2147483648),
    recommended: booleanField(body.recommended, 'recommended'),
    skus,
  };
}

@Controller()
export class CatalogController {
  constructor(
    @Inject('DB_POOL') private readonly pool: Pool,
    private readonly adminAuth: AdminAuth,
  ) {}

  private async products(includeAll: boolean, categoryId: number | null, categoryView: boolean, productId: number | null = null, withDetails = false) {
    const {rows} = await this.pool.query(`
      SELECT p.id, p.name, p.description, p.image_url AS "imageUrl", p.category_id AS "categoryId",
             p.published, p.frozen, p.home_order AS "homeOrder", p.category_order AS "categoryOrder", p.recommended,
             ${withDetails ? 'p.extra_image_urls AS "extraImages", p.description_blocks AS "descriptionBlocks", p.description_html AS "descriptionHtml",' : ''}
             COALESCE(json_agg(json_build_object(
               'id', s.id, 'name', s.name, 'priceCents', s.price_cents
             ) ORDER BY s.id) FILTER (WHERE s.id IS NOT NULL), '[]') AS skus
        FROM product p
        LEFT JOIN sku s ON s.product_id = p.id AND s.active
       WHERE ($1::boolean OR p.published) AND ($2::integer IS NULL OR p.category_id = $2)
         AND ($4::integer IS NULL OR p.id = $4)
       GROUP BY p.id
       ORDER BY CASE WHEN $3::boolean THEN false ELSE p.recommended END DESC,
                CASE WHEN $3 THEN p.category_order ELSE p.home_order END ASC, p.id
    `, [includeAll, categoryId, categoryView, productId]);
    if (!withDetails) return rows;
    return rows.map(({extraImages, ...product}) => ({
      ...product, imageUrls: product.imageUrl ? [product.imageUrl, ...extraImages] : [],
    }));
  }

  @Get('products')
  @Header('Cache-Control', 'no-store')
  list(
    @Headers('cookie') cookie: string | undefined,
    @Query('categoryId') rawCategory: unknown,
    @Query('view') view: unknown,
    @Query('includeAll') includeAll: unknown,
  ) {
    if (includeAll !== undefined && includeAll !== '0' && includeAll !== '1') {
      throw new BadRequestException('includeAll 必须为 0 或 1');
    }
    if (includeAll === '1') this.adminAuth.requireSession(cookie);
    if (view !== undefined && view !== 'home' && view !== 'category') {
      throw new BadRequestException('商品视图不合法');
    }
    const categoryId = rawCategory === undefined ? null : parseId(rawCategory, '分类编号');
    return this.products(includeAll === '1', categoryId, view === 'category' || (view === undefined && categoryId !== null));
  }

  @Get('products/:id')
  @Header('Cache-Control', 'no-store')
  async productDetail(@Param('id') rawId: string) {
    const [product] = await this.products(false, null, false, parseId(rawId, '商品编号'), true);
    if (!product) throw new NotFoundException('商品不存在或已下架');
    const { descriptionHtml, ...details } = product;
    const html = descriptionHtml ?? legacyDescriptionHtml(details.description, details.descriptionBlocks);
    return { ...details, descriptionNodes: descriptionNodes(html) };
  }

  @Get('admin/products')
  @UseGuards(AdminSessionGuard)
  @Header('Cache-Control', 'no-store')
  async listAdminProducts() {
    const products = await this.products(true, null, false, null, true);
    return products.map(product => ({
      ...product,
      descriptionHtml: product.descriptionHtml ?? legacyDescriptionHtml(product.description, product.descriptionBlocks),
    }));
  }

  @Post('admin/products')
  @UseGuards(AdminSessionGuard)
  createProduct(@Body() body: unknown) {
    return this.saveProduct(null, body);
  }

  @Put('admin/products/:id')
  @UseGuards(AdminSessionGuard)
  updateProduct(
    @Param('id') rawId: string,
    @Body() body: unknown,
  ) {
    return this.saveProduct(parseId(rawId, '商品编号'), body);
  }

  private async saveProduct(id: number | null, body: unknown) {
    const product = productInput(body, id);
    const fields = [product.name, product.description, product.imageUrl, product.categoryId,
      product.published, product.homeOrder, product.categoryOrder, product.recommended, product.blocks, product.html, product.extraImages];
    try {
      return await inTransaction(this.pool, async client => {
        const {rows: [row]} = id === null
          ? await client.query<{id: number}>(`
            INSERT INTO product(name, description, image_url, category_id, published, home_order, category_order, recommended, description_blocks, description_html, extra_image_urls)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::jsonb, '[]'), $10, COALESCE($11::text[], '{}')) RETURNING id
          `, fields)
          : await client.query<{id: number}>(`
            UPDATE product
               SET name=$1, description=$2, image_url=$3, category_id=$4, published=$5,
                   home_order=$6, category_order=$7, recommended=$8,
                   extra_image_urls=COALESCE($11::text[], array_remove(extra_image_urls, $3::text)),
                   description_blocks=COALESCE($9::jsonb, description_blocks),
                   description_html=CASE WHEN $10::text IS NOT NULL THEN $10
                                         WHEN $9::jsonb IS NOT NULL THEN NULL ELSE description_html END
             WHERE id=$12 RETURNING id
          `, [...fields, id]);
        if (!row) throw new NotFoundException('商品不存在');

        if (id !== null) await client.query('UPDATE sku SET active = false WHERE product_id = $1 AND active', [row.id]);
        for (const sku of product.skus) {
          if (sku.id === null) {
            await client.query('INSERT INTO sku(product_id, name, price_cents) VALUES ($1, $2, $3)',
              [row.id, sku.name, sku.priceCents]);
          } else {
            const result = await client.query(`
              UPDATE sku SET name = $1, price_cents = $2, active = true WHERE id = $3 AND product_id = $4
            `, [sku.name, sku.priceCents, sku.id, row.id]);
            if (!result.rowCount) throw new BadRequestException('规格不属于该商品');
          }
        }
        return row;
      });
    } catch (error) {
      if (databaseError(error, '23503')) throw new BadRequestException('商品分类不存在');
      throw error;
    }
  }

  @Patch('admin/products/:id/availability')
  @UseGuards(AdminSessionGuard)
  async setAvailability(
    @Param('id') rawId: string,
    @Body() body: unknown,
  ) {
    const id = parseId(rawId, '商品编号');
    const frozen = booleanField(record(body).frozen, 'frozen');
    const {rows: [product]} = await this.pool.query(
      'UPDATE product SET frozen = $1 WHERE id = $2 RETURNING id, frozen', [frozen, id],
    );
    if (!product) throw new NotFoundException('商品不存在');
    return product;
  }

  @Get('categories')
  async categories() {
    const {rows} = await this.pool.query(`SELECT ${categoryFields} FROM category ORDER BY sort_order, id`);
    return rows;
  }

  @Post('admin/categories')
  @UseGuards(AdminSessionGuard)
  createCategory(@Body() body: unknown) {
    return this.saveCategory(null, body);
  }

  @Put('admin/categories/:id')
  @UseGuards(AdminSessionGuard)
  updateCategory(
    @Param('id') rawId: string,
    @Body() body: unknown,
  ) {
    return this.saveCategory(parseId(rawId, '分类编号'), body);
  }

  private async saveCategory(id: number | null, value: unknown) {
    const body = record(value);
    const name = textField(body.name, '分类名称', 100);
    const order = integerField(body.sortOrder, '分类排序', -2147483648);
    try {
      const {rows: [category]} = id === null
        ? await this.pool.query(`INSERT INTO category(name, sort_order) VALUES ($1, $2) RETURNING ${categoryFields}`, [name, order])
        : await this.pool.query(`UPDATE category SET name = $1, sort_order = $2 WHERE id = $3 RETURNING ${categoryFields}`,
          [name, order, id]);
      if (!category) throw new NotFoundException('分类不存在');
      return category;
    } catch (error) {
      if (databaseError(error, '23505')) throw new ConflictException('分类名称已存在');
      throw error;
    }
  }

  @Delete('admin/categories/:id')
  @UseGuards(AdminSessionGuard)
  @HttpCode(204)
  async deleteCategory(@Param('id') rawId: string) {
    try {
      const result = await this.pool.query('DELETE FROM category WHERE id = $1', [parseId(rawId, '分类编号')]);
      if (!result.rowCount) throw new NotFoundException('分类不存在');
    } catch (error) {
      if (databaseError(error, '23503')) throw new ConflictException('分类下仍有商品');
      throw error;
    }
  }

  @Get('settings')
  async settings() {
    const {rows: [settings]} = await this.pool.query(`SELECT ${settingFields} FROM shop_settings WHERE id = 1`);
    return settings;
  }

  @Put('admin/settings')
  @UseGuards(AdminSessionGuard)
  async updateSettings(@Body() value: unknown) {
    const body = record(value);
    const {rows: [settings]} = await this.pool.query(`
      UPDATE shop_settings SET shipping_fee_cents = $1, free_shipping_threshold_cents = $2
       WHERE id = 1 RETURNING ${settingFields}
    `, [integerField(body.shippingFeeCents, '运费'), integerField(body.freeShippingThresholdCents, '包邮门槛')]);
    return settings;
  }

  @Post('admin/images')
  @UseGuards(AdminSessionGuard)
  @UseInterceptors(FileInterceptor('image', {limits: {fileSize: 5 * 1024 * 1024, files: 1, fields: 0}}))
  async uploadImage(@UploadedFile() file: {buffer: Buffer} | undefined) {
    if (!file || !Buffer.isBuffer(file.buffer)) throw new BadRequestException('请提交图片');
    const filename = randomUUID() + '.' + imageExtension(file.buffer);
    await mkdir(uploadDirectory(), {recursive: true});
    await writeFile(join(uploadDirectory(), filename), file.buffer, {flag: 'wx'});
    return {url: '/uploads/' + filename};
  }
}
