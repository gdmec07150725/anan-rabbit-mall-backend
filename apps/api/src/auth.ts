import {createHash, randomBytes} from 'node:crypto';
import {BadRequestException, ServiceUnavailableException, UnauthorizedException} from '@nestjs/common';
import type {Pool} from 'pg';
import {inTransaction} from './validation';

export interface CustomerIdentity {
  id: number;
  name: string;
  phone: string | null;
  group_id: number | null;
  openid: string;
}

export const defaultWechatName = '微信顾客';

export function demoEnabled(): boolean {
  return process.env.DEMO_MODE === '1' && process.env.NODE_ENV !== 'production';
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest();

export async function requireCustomer(
  pool: Pool,
  authorization: string | undefined,
): Promise<CustomerIdentity> {
  const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) throw new UnauthorizedException('请先登录');
  const {rows} = await pool.query<CustomerIdentity>(`
    SELECT c.id, c.name, c.phone, c.group_id, c.openid
      FROM customer_session s
      JOIN customer c ON c.id = s.customer_id
     WHERE s.token_hash = $1 AND s.expires_at > now()
       AND ($2::boolean OR c.openid NOT LIKE 'demo:%')
  `, [tokenHash(token), demoEnabled()]);
  if (!rows[0]) throw new UnauthorizedException('登录已失效，请重新登录');
  return rows[0];
}

export async function issueCustomerSession(pool: Pool, openid: string, name: string) {
  const token = randomBytes(32).toString('base64url');
  const isDemo = openid.startsWith('demo:');
  const {nickname_set, ...user} = await inTransaction(pool, async client => {
    const {rows: [customer]} = await client.query<Pick<CustomerIdentity, 'id' | 'name' | 'phone'> & {nickname_set: boolean}>(`
      INSERT INTO customer(openid, name, group_id)
      VALUES ($1, $2, CASE WHEN $3::boolean THEN (SELECT id FROM customer_group WHERE name = '体验顾客') ELSE NULL END)
      ON CONFLICT (openid) DO UPDATE SET openid = EXCLUDED.openid
      RETURNING id, name, phone, nickname_set
    `, [openid, name, demoEnabled() && isDemo]);
    await client.query(`
      INSERT INTO customer_session(token_hash, customer_id, expires_at)
      VALUES ($1, $2, now() + INTERVAL '1 day')
    `, [tokenHash(token), customer.id]);
    return customer;
  });
  return isDemo ? {token, user} : {token, user, nicknamePending: user.name === defaultWechatName && !nickname_set};
}

const wechatOrigin = 'https://api.weixin.qq.com';

function wechatCredentials() {
  const {WECHAT_APP_ID: appid, WECHAT_APP_SECRET: secret} = process.env;
  if (!appid || !secret) throw new ServiceUnavailableException('小程序登录服务尚未配置');
  return {appid, secret};
}

async function wechatRequest<T>(path: string, query: Record<string, string>, body?: object): Promise<T> {
  const url = new URL(path, wechatOrigin);
  url.search = new URLSearchParams(query).toString();
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? {'Content-Type': 'application/json'} : undefined,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error('WeChat HTTP error');
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('WeChat response error');
    return data as T;
  } catch {
    throw new ServiceUnavailableException('微信服务暂时不可用，请稍后再试');
  }
}

export async function wechatOpenid(code: string): Promise<string> {
  const response = await wechatRequest<{openid?: string; errcode?: number}>('/sns/jscode2session', {
    ...wechatCredentials(),
    js_code: code,
    grant_type: 'authorization_code',
  });
  if (response.errcode === 40029 || response.errcode === 40163) {
    throw new UnauthorizedException('微信登录凭证已失效，请重新登录');
  }
  if (response.errcode || typeof response.openid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(response.openid)) {
    throw new ServiceUnavailableException('微信登录服务暂时不可用，请稍后再试');
  }
  return response.openid;
}

let cachedToken: {value: string; refreshAt: number; appid: string} | undefined;

async function accessToken(): Promise<string> {
  const credentials = wechatCredentials();
  if (cachedToken?.appid === credentials.appid && cachedToken.refreshAt > Date.now()) return cachedToken.value;
  const response = await wechatRequest<{access_token?: string; expires_in?: number; errcode?: number}>(
    '/cgi-bin/stable_token', {}, {...credentials, grant_type: 'client_credential', force_refresh: false},
  );
  if (response.errcode || !response.access_token || typeof response.expires_in !== 'number') {
    throw new ServiceUnavailableException('微信手机号服务暂时不可用，请稍后再试');
  }
  cachedToken = {value: response.access_token, refreshAt: Date.now() + (response.expires_in - 60) * 1000, appid: credentials.appid};
  return response.access_token;
}

export async function wechatAppRequest<T extends {errcode?: number}>(path: string, body: object) {
  const call = async () => wechatRequest<T>(path,{access_token: await accessToken()},body);
  const response = await call();
  if (response.errcode !== 40001 && response.errcode !== 42001) return response;
  cachedToken = undefined;
  return call();
}

export async function verifiedWechatPhone(code: string): Promise<string> {
  const queryPhone = async () => wechatRequest<{
    errcode?: number;
    phone_info?: {phoneNumber?: string; purePhoneNumber?: string; countryCode?: string; watermark?: {appid?: string}};
  }>('/wxa/business/getuserphonenumber', {access_token: await accessToken()}, {code});

  let response = await queryPhone();
  if (response.errcode === 40001 || response.errcode === 42001) {
    cachedToken = undefined;
    response = await queryPhone();
  }
  if (response.errcode === 40029 || response.errcode === 40163) {
    throw new BadRequestException('微信手机号授权已失效，请重新授权');
  }
  const info = response.phone_info;
  if (response.errcode || info?.watermark?.appid !== wechatCredentials().appid ||
      typeof info?.purePhoneNumber !== 'string' || !/^\d{5,15}$/.test(info.purePhoneNumber) ||
      typeof info.countryCode !== 'string' || !/^\d{1,3}$/.test(info.countryCode)) {
    throw new ServiceUnavailableException('微信手机号服务暂时不可用，请稍后再试');
  }
  return info.countryCode === '86' ? info.purePhoneNumber : '+' + info.countryCode + info.purePhoneNumber;
}
