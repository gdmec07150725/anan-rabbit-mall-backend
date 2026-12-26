import {
  Body, CanActivate, Controller, ExecutionContext, Get, Headers, HttpCode, HttpException, HttpStatus,
  Injectable, Post, Res, UnauthorizedException, UseGuards,
} from '@nestjs/common';
import {randomBytes, scrypt, scryptSync, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import type {CookieOptions, Request, Response} from 'express';
import {record} from './validation';

const derivePassword = promisify(scrypt);
const cookieName = 'anan_admin_session';
const sessionLifetime = 12 * 60 * 60 * 1000;
const loginWindow = 60 * 1000;
const maxLoginAttempts = 10;

export type AdminCredentials = {username: string; password: string; secureCookies?: boolean};
export type AdminRequest = Request & {adminUsername: string};

export class AdminAuth {
  private readonly salt = randomBytes(16);
  private readonly passwordHash: Buffer;
  private readonly sessions = new Map<string, number>();
  private attempts = {count: 0, expiresAt: 0};
  readonly username: string;
  readonly cookieOptions: CookieOptions;

  constructor({username, password, secureCookies = false}: AdminCredentials) {
    if (!username.trim() || !password || password.length > 256) throw new Error('管理员账号或密码配置无效');
    this.username = username.trim();
    this.passwordHash = scryptSync(password, this.salt, 32);
    this.cookieOptions = {httpOnly: true, secure: secureCookies, sameSite: 'strict', path: '/api'};
  }

  async signIn(value: unknown, cookie: string | undefined): Promise<string> {
    const {username, password} = record(value);
    if (typeof username !== 'string' || typeof password !== 'string' || username.length > 256 || !password || password.length > 256) {
      throw new UnauthorizedException('账号或密码不正确');
    }
    const now = Date.now();
    if (now >= this.attempts.expiresAt) this.attempts = {count: 0, expiresAt: now + loginWindow};
    if (this.attempts.count >= maxLoginAttempts) {
      throw new HttpException('登录尝试过多，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.attempts.count++;
    const received = await derivePassword(password, this.salt, 32) as Buffer;
    if (!timingSafeEqual(received, this.passwordHash) || username.trim() !== this.username) {
      throw new UnauthorizedException('账号或密码不正确');
    }

    this.attempts = {count: 0, expiresAt: 0};
    this.signOut(cookie);
    for (const [id, end] of this.sessions) if (end <= now) this.sessions.delete(id);
    const id = randomBytes(32).toString('base64url');
    this.sessions.set(id, Date.now() + sessionLifetime);
    return id;
  }

  requireSession(cookie: string | undefined): string {
    const id = this.sessionId(cookie);
    if (!id) throw new UnauthorizedException('请先登录商家后台');
    const expiresAt = this.sessions.get(id);
    if (!expiresAt || expiresAt <= Date.now()) {
      this.sessions.delete(id);
      throw new UnauthorizedException('登录已失效，请重新登录');
    }
    return this.username;
  }

  signOut(cookie: string | undefined): void {
    const id = this.sessionId(cookie);
    if (id) this.sessions.delete(id);
  }

  private sessionId(cookie: string | undefined): string | undefined {
    return cookie?.match(/(?:^|;\s*)anan_admin_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  }
}

@Injectable()
export class AdminSessionGuard implements CanActivate {
  constructor(private readonly auth: AdminAuth) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AdminRequest>();
    request.adminUsername = this.auth.requireSession(request.headers.cookie);
    return true;
  }
}

@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly auth: AdminAuth) {}

  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({passthrough: true}) response: Response) {
    const session = await this.auth.signIn(body, cookie);
    response.cookie(cookieName, session, {...this.auth.cookieOptions, maxAge: sessionLifetime});
    return {username: this.auth.username};
  }

  @Get('session')
  @UseGuards(AdminSessionGuard)
  session() {
    return {username: this.auth.username};
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Headers('cookie') cookie: string | undefined, @Res({passthrough: true}) response: Response): void {
    this.auth.signOut(cookie);
    response.clearCookie(cookieName, this.auth.cookieOptions);
  }
}
