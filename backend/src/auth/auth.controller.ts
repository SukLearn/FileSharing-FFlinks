import { Body, Controller, Get, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { AppRequest, AuthUser } from '../common/request';
import { ClientIp, CurrentUser } from '../common/request';
import { ZodPipe } from '../common/zod.pipe';
import { AppConfig } from '../config/app-config';
import { ensureCsrfCookie } from '../security/csrf.middleware';
import {
  ChangePasswordInput,
  changePasswordSchema,
  LoginInput,
  loginSchema,
  RegisterInput,
  registerSchema,
} from './auth.schemas';
import { AuthService } from './auth.service';
import { AuthGuard } from './guards';
import { SessionService } from './session.service';

const presentUser = (u: AuthUser) => ({ id: u.id, username: u.username, email: u.email, role: u.role });

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly config: AppConfig,
  ) {}

  /** Issues (or returns) the CSRF token for this browser. */
  @Get('csrf')
  csrf(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { csrfToken: ensureCsrfCookie(req, res, this.config) };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser | null, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { user: user ? presentUser(user) : null };
  }

  @Post('register')
  @HttpCode(201)
  async register(
    @Body(new ZodPipe(registerSchema)) body: RegisterInput,
    @ClientIp() ip: string,
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { user, token } = await this.auth.register(body, ip, req.headers['user-agent']);
    this.sessions.setCookie(res, token);
    return { user: presentUser(user) };
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body(new ZodPipe(loginSchema)) body: LoginInput,
    @ClientIp() ip: string,
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (req.sessionId) await this.sessions.destroy(req.sessionId);
    const { user, token } = await this.auth.login(body, ip, req.headers['user-agent']);
    this.sessions.setCookie(res, token);
    return { user: presentUser(user) };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response): Promise<void> {
    if (req.sessionId) await this.sessions.destroy(req.sessionId);
    this.sessions.clearCookie(res);
  }

  @Post('logout-all')
  @UseGuards(AuthGuard)
  @HttpCode(204)
  async logoutAll(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.sessions.destroyAllForUser(user.id);
    this.sessions.clearCookie(res);
  }

  @Post('password')
  @UseGuards(AuthGuard)
  @HttpCode(204)
  async changePassword(
    @Body(new ZodPipe(changePasswordSchema)) body: ChangePasswordInput,
    @CurrentUser() user: AuthUser,
    @Req() req: AppRequest,
    @ClientIp() ip: string,
  ): Promise<void> {
    await this.auth.changePassword(user, req.sessionId!, body, ip);
  }
}
