import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import type { Pool } from 'pg';
import { resolve } from 'node:path';
import { CatalogController } from './catalog.controller';
import { HomeContentController } from './home-content.controller';
import { CustomersController } from './customers.controller';
import { CheckoutPaymentController, type PaymentClient } from './checkout-payment.controller';
import { WechatPayment } from './wechat-payment';
import { OrdersController } from './orders.controller';
import { WechatShippingController, type ShippingRequest } from './wechat-shipping.controller';
import { wechatAppRequest } from './auth';
import { OrderRefundController } from './order-refund.controller';
import { AdminOrdersController } from './admin-orders.controller';
import { AdminAuth, AdminAuthController, AdminSessionGuard } from './admin-auth';
import type { AdminCredentials } from './admin-auth';

export async function createApp(pool: Pool, credentials: AdminCredentials,
    getPayment: () => PaymentClient = WechatPayment.fromEnvironment,
    shippingRequest: ShippingRequest = wechatAppRequest) {
  const adminAuth = new AdminAuth(credentials);

  @Module({
    controllers: [CatalogController, HomeContentController, CustomersController, OrdersController, CheckoutPaymentController, OrderRefundController, WechatShippingController, AdminOrdersController, AdminAuthController],
    providers: [
      { provide: 'DB_POOL', useValue: pool },
      { provide: 'WECHAT_PAYMENT', useValue: getPayment },
      { provide: 'WECHAT_SHIPPING_REQUEST', useValue: shippingRequest },
      { provide: AdminAuth, useValue: adminAuth },
      AdminSessionGuard,
    ],
  })
  class ShopModule {}

  const app = await NestFactory.create<NestExpressApplication>(ShopModule, {logger:false,abortOnError:false,rawBody:true});
  app.setGlobalPrefix('api');
  app.useStaticAssets(resolve(process.env.UPLOAD_DIR || '.data/uploads'), {
    prefix:'/uploads/',
    index:false,
    dotfiles:'deny',
    setHeaders:res => res.setHeader('X-Content-Type-Options','nosniff'),
  });
  app.use('/api', (_req: unknown,res: {setHeader(name: string,value: string): void},next: ()=>void) => {
    res.setHeader('Cache-Control','no-store');
    next();
  });
  return app;
}
