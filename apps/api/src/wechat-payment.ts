import { BadGatewayException, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { createDecipheriv, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';

export type WechatTrade = {
  appid: string;
  mchid: string;
  out_trade_no: string;
  trade_state: string;
  transaction_id?: string;
  success_time?: string;
  payer?: { openid: string };
  amount?: { total: number; currency: string };
};

export type WechatRefund = {
  out_refund_no: string;
  out_trade_no: string;
  transaction_id: string;
  status: 'SUCCESS' | 'CLOSED' | 'PROCESSING' | 'ABNORMAL';
  amount: { refund: number; total: number };
};

class WechatPayError extends BadGatewayException {
  constructor(readonly code: string) {
    super('微信支付请求未完成，请稍后重试');
  }
}

export class WechatPayment {
  private readonly privateKey;
  private readonly publicKey;

  constructor(
    readonly appid: string,
    readonly mchid: string,
    private readonly serial: string,
    private readonly publicKeyId: string,
    private readonly notifyUrl: string,
    private readonly apiKey: Buffer,
    privateKeyPem: Buffer,
    publicKeyPem: Buffer,
  ) {
    this.privateKey = createPrivateKey(privateKeyPem);
    this.publicKey = createPublicKey(publicKeyPem);
  }

  static fromEnvironment() {
    const {
      WECHAT_APP_ID, WECHAT_PAY_MCH_ID, WECHAT_PAY_SERIAL, WECHAT_PAY_PRIVATE_KEY_FILE,
      WECHAT_PAY_PUBLIC_KEY_ID, WECHAT_PAY_PUBLIC_KEY_FILE, WECHAT_PAY_API_V3_KEY, WECHAT_PAY_NOTIFY_URL,
    } = process.env;
    try {
      if (!WECHAT_APP_ID || !/^wx[0-9a-f]{16}$/i.test(WECHAT_APP_ID) ||
          !WECHAT_PAY_MCH_ID || !/^\d+$/.test(WECHAT_PAY_MCH_ID) ||
          !WECHAT_PAY_SERIAL || !/^[0-9a-f]+$/i.test(WECHAT_PAY_SERIAL) ||
          !WECHAT_PAY_PUBLIC_KEY_ID || !/^PUB_KEY_ID_\d+$/.test(WECHAT_PAY_PUBLIC_KEY_ID) ||
          !WECHAT_PAY_PRIVATE_KEY_FILE || !WECHAT_PAY_PUBLIC_KEY_FILE ||
          !WECHAT_PAY_API_V3_KEY || Buffer.byteLength(WECHAT_PAY_API_V3_KEY) !== 32 || !WECHAT_PAY_NOTIFY_URL) {
        throw new Error('missing payment parameters');
      }
      const url = new URL(WECHAT_PAY_NOTIFY_URL);
      if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password) {
        throw new Error('invalid notification URL');
      }
      return new WechatPayment(WECHAT_APP_ID, WECHAT_PAY_MCH_ID, WECHAT_PAY_SERIAL, WECHAT_PAY_PUBLIC_KEY_ID,
        url.href, Buffer.from(WECHAT_PAY_API_V3_KEY), readFileSync(WECHAT_PAY_PRIVATE_KEY_FILE),
        readFileSync(WECHAT_PAY_PUBLIC_KEY_FILE));
    } catch {
      throw new ServiceUnavailableException('店铺微信支付尚未配置完成');
    }
  }

  private sign(text: string) {
    return sign('RSA-SHA256', Buffer.from(text), this.privateKey).toString('base64');
  }

  private verified(headers: (name: string) => string | null, body: Buffer) {
    const timestamp = headers('wechatpay-timestamp');
    const nonce = headers('wechatpay-nonce');
    const signature = headers('wechatpay-signature');
    return timestamp !== null && /^\d{10}$/.test(timestamp) &&
      Math.abs(Number(timestamp) - Math.floor(Date.now() / 1000)) <= 300 &&
      !!nonce && !!signature && headers('wechatpay-serial') === this.publicKeyId &&
      verify('RSA-SHA256', Buffer.concat([Buffer.from(timestamp + '\n' + nonce + '\n'), body, Buffer.from('\n')]),
        this.publicKey, Buffer.from(signature, 'base64'));
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: object) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const payload = body ? JSON.stringify(body) : '';
    const signature = this.sign([method, path, timestamp, nonce, payload, ''].join('\n'));
    let response: Response;
    let raw: Buffer;
    try {
      response = await fetch('https://api.mch.weixin.qq.com' + path, {
        method, body: body ? payload : undefined,
        headers: {
          Authorization: 'WECHATPAY2-SHA256-RSA2048 ' +
            `mchid="${this.mchid}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${this.serial}",signature="${signature}"`,
          'Wechatpay-Serial': this.publicKeyId,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'AnanRabbitMall/1.0',
        },
        signal: AbortSignal.timeout(4000),
        redirect: 'error',
      });
      raw = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new BadGatewayException('暂时无法连接微信支付，请重试');
    }
    if (method === 'POST' && path.endsWith('/close') && response.status === 204 && !raw.length) return undefined as T;
    if (!this.verified(name => response.headers.get(name), raw)) {
      throw new BadGatewayException('暂时无法确认微信支付结果，请重试');
    }
    let data;
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new BadGatewayException('微信支付响应异常，请重试');
    }
    if (!response.ok) throw new WechatPayError(typeof data?.code === 'string' ? data.code : '');
    return data as T;
  }

  async prepay(number: string, openid: string, total: number, expiresAt: Date) {
    const { prepay_id } = await this.request<{prepay_id: string}>('POST', '/v3/pay/transactions/jsapi', {
      appid: this.appid, mchid: this.mchid, description: '安安家的兔毛商城',
      out_trade_no: number, time_expire: expiresAt.toISOString().replace(/\.\d{3}Z$/, '+00:00'),
      notify_url: this.notifyUrl, amount: { total, currency: 'CNY' }, payer: { openid },
    });
    if (!prepay_id) throw new BadGatewayException('微信支付未返回预支付单');
    return prepay_id;
  }

  payParameters(prepayId: string) {
    const timeStamp = String(Math.floor(Date.now() / 1000));
    const nonceStr = randomBytes(16).toString('hex');
    const packageValue = 'prepay_id=' + prepayId;
    return {
      timeStamp, nonceStr, package: packageValue, signType: 'RSA' as const,
      paySign: this.sign([this.appid, timeStamp, nonceStr, packageValue, ''].join('\n')),
    };
  }

  async query(number: string) {
    try {
      return await this.request<WechatTrade>('GET',
        '/v3/pay/transactions/out-trade-no/' + number + '?mchid=' + this.mchid);
    } catch (error) {
      if (error instanceof WechatPayError && error.code === 'ORDER_NOT_EXIST') return null;
      throw error;
    }
  }

  async close(number: string) {
    await this.request('POST', '/v3/pay/transactions/out-trade-no/' + number + '/close', { mchid: this.mchid });
  }

  refund(number: string, transactionId: string, total: number) {
    const notify = new URL(this.notifyUrl);
    notify.pathname = notify.pathname.replace(/\/$/,'') + '/refund';
    return this.request<WechatRefund>('POST','/v3/refund/domestic/refunds',{
      transaction_id: transactionId,
      out_refund_no: number,
      reason: '商城订单取消',
      amount: { refund: total,total,currency: 'CNY' },
      notify_url: notify.href,
    });
  }

  async queryRefund(number: string) {
    try {
      return await this.request<WechatRefund>('GET','/v3/refund/domestic/refunds/' + number);
    } catch (error) {
      if (error instanceof WechatPayError && error.code === 'RESOURCE_NOT_EXISTS') return null;
      throw error;
    }
  }

  readNotice(headers: IncomingHttpHeaders, raw: Buffer | undefined): WechatTrade {
    return this.parseNotice<WechatTrade>(headers,raw, ['TRANSACTION.SUCCESS']);
  }

  readRefundNotice(headers: IncomingHttpHeaders, raw: Buffer | undefined): WechatRefund & { mchid: string } {
    const { refund_status, ...notice } = this.parseNotice<Omit<WechatRefund,'status'> & {
      mchid: string; refund_status: WechatRefund['status'];
    }>(headers,raw,['REFUND.SUCCESS','REFUND.CLOSED','REFUND.ABNORMAL']);
    return { ...notice, status: refund_status };
  }

  private parseNotice<T>(headers: IncomingHttpHeaders, raw: Buffer | undefined, acceptedEvents: string[]): T {
    if (!raw || !this.verified(name => {
      const value = headers[name];
      return typeof value === 'string' ? value : null;
    }, raw)) throw new BadRequestException('无效的微信支付通知');
    try {
      const { event_type, resource } = JSON.parse(raw.toString('utf8'));
      if (!acceptedEvents.includes(event_type) || resource.algorithm !== 'AEAD_AES_256_GCM') throw new Error();
      const ciphertext = Buffer.from(resource.ciphertext, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', this.apiKey, Buffer.from(resource.nonce));
      decipher.setAuthTag(ciphertext.subarray(-16));
      decipher.setAAD(Buffer.from(resource.associated_data || ''));
      return JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'));
    } catch {
      throw new BadRequestException('无效的微信支付通知内容');
    }
  }
}
