import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import * as argon2 from 'argon2';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  ACCESS_TOKEN_TTL_DEFAULT,
  AUTH_AUDIENCE,
  AUTH_ISSUER,
  REFRESH_COOKIE_PATH,
  REFRESH_TOKEN_TTL_DEFAULT,
} from './auth.constants.js';
import type { AuthPayload, AuthenticatedUser, TokenPair } from './auth.types.js';
import type { LoginDto } from './dto/login.dto.js';
import type { RegisterDto } from './dto/register.dto.js';
import type { GoogleIdentity } from './google.strategy.js';
import { getAllowedWebOrigins } from '../config/web-origins.js';

const argonOptions = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

type RefreshClaims = Readonly<{ sub: string; sid: string; tokenUse: 'refresh' }>;
const RESET_TOKEN_TTL_MINUTES_DEFAULT = 30;
const EMAIL_VERIFICATION_TTL_MINUTES_DEFAULT = 30;
const OAUTH_TICKET_TTL_SECONDS = 120;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly accessSecret: string;
  private readonly refreshSecret: string;
  private readonly webOrigin: string;
  private readonly allowedWebOrigins: ReadonlySet<string>;
  private readonly resetTokenTtlMinutes: number;
  private readonly emailVerificationTtlMinutes: number;
  private readonly resendApiKey: string | undefined;
  private readonly emailFrom: string | undefined;
  readonly accessTokenTtlSeconds: number;
  readonly refreshTokenTtlSeconds: number;
  readonly refreshCookieOptions: Readonly<{
    httpOnly: true;
    secure: boolean;
    sameSite: 'strict';
    path: string;
    maxAge: number;
  }>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    config: ConfigService,
  ) {
    this.accessSecret = this.getSecret(config, 'JWT_ACCESS_SECRET');
    this.refreshSecret = this.getSecret(config, 'JWT_REFRESH_SECRET');

    if (this.accessSecret === this.refreshSecret) {
      throw new Error('JWT access and refresh secrets must be different');
    }

    this.accessTokenTtlSeconds = this.getPositiveInteger(
      config,
      'JWT_ACCESS_TTL_SECONDS',
      ACCESS_TOKEN_TTL_DEFAULT,
    );
    this.refreshTokenTtlSeconds = this.getPositiveInteger(
      config,
      'JWT_REFRESH_TTL_SECONDS',
      REFRESH_TOKEN_TTL_DEFAULT,
    );
    this.webOrigin = new URL(config.get<string>('WEB_ORIGIN') ?? 'http://localhost:3000').origin;
    this.allowedWebOrigins = new Set(getAllowedWebOrigins(
      config.get<string>('WEB_ORIGIN'),
      config.get<string>('NODE_ENV') === 'production',
    ));
    this.resetTokenTtlMinutes = this.getPositiveInteger(
      config,
      'PASSWORD_RESET_TTL_MINUTES',
      RESET_TOKEN_TTL_MINUTES_DEFAULT,
    );
    this.emailVerificationTtlMinutes = this.getPositiveInteger(
      config,
      'EMAIL_VERIFICATION_TTL_MINUTES',
      EMAIL_VERIFICATION_TTL_MINUTES_DEFAULT,
    );
    this.resendApiKey = config.get<string>('RESEND_API_KEY');
    this.emailFrom = config.get<string>('EMAIL_FROM');
    this.refreshCookieOptions = {
      httpOnly: true,
      secure: config.get<string>('NODE_ENV') === 'production',
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
      maxAge: this.refreshTokenTtlSeconds * 1000,
    };
  }

  async register(dto: RegisterDto, origin?: string): Promise<void> {
    this.assertEmailDeliveryConfigured();
    const email = this.normalizeEmail(dto.email);
    const username = this.normalizeUsername(dto.username);

    try {
      const user = await this.prisma.user.create({
        data: {
          email,
          username,
          passwordHash: null,
          emailVerifiedAt: null,
        },
      });

      const token = await this.createEmailVerificationToken(user.id);
      this.deliverEmailVerification(email, token, dto.locale ?? 'ru', origin);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return;
      }

      throw error;
    }
  }

  async requestEmailVerification(
    emailValue: string,
    locale: 'ru' | 'uk' | 'en',
    origin?: string,
  ): Promise<void> {
    this.assertEmailDeliveryConfigured();
    const email = this.normalizeEmail(emailValue);
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, emailVerifiedAt: true },
    });
    if (!user || user.emailVerifiedAt) return;

    const token = await this.createEmailVerificationToken(user.id);
    this.deliverEmailVerification(email, token, locale, origin);
  }

  async verifyEmail(token: string, password: string): Promise<{
    payload: AuthPayload;
    refreshToken: string;
  }> {
    if (token.length < 32 || token.length > 128) {
      throw new UnauthorizedException('Email verification link is invalid or expired');
    }

    const now = new Date();
    const tokenHash = this.hashToken(token);
    const passwordHash = await argon2.hash(password, argonOptions);
    const sessionId = randomUUID();
    const verified = await this.prisma.$transaction(async (transaction) => {
      const verification = await transaction.emailVerificationToken.findUnique({
        where: { tokenHash },
        include: { user: true },
      });
      if (
        !verification ||
        verification.usedAt ||
        verification.expiresAt <= now ||
        verification.user.emailVerifiedAt
      ) {
        return null;
      }

      const consumed = await transaction.emailVerificationToken.updateMany({
        where: { id: verification.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) return null;

      await transaction.emailVerificationToken.updateMany({
        where: { userId: verification.userId, usedAt: null },
        data: { usedAt: now },
      });

      const user = await transaction.user.update({
        where: { id: verification.userId },
        data: { emailVerifiedAt: now, passwordHash },
        select: { id: true, username: true, email: true, role: true },
      });
      await transaction.authSession.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      });
      await transaction.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      await transaction.oAuthLoginTicket.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });

      const tokens = await this.createTokenPair(user.id, sessionId);
      await transaction.authSession.create({
        data: {
          id: sessionId,
          userId: user.id,
          refreshTokenHash: this.hashToken(tokens.refreshToken),
          expiresAt: this.refreshExpiry(),
        },
      });
      return { user, tokens };
    });

    if (!verified) throw new UnauthorizedException('Email verification link is invalid or expired');
    return {
      payload: this.toPayload(verified.user, verified.tokens.accessToken),
      refreshToken: verified.tokens.refreshToken,
    };
  }

  async login(dto: LoginDto): Promise<{ payload: AuthPayload; refreshToken: string }> {
    const identifier = dto.identifier.trim();
    const user = await this.prisma.user.findUnique({
      where: identifier.includes('@')
        ? { email: this.normalizeEmail(identifier) }
        : { username: this.normalizeUsername(identifier) },
      select: {
        id: true,
        username: true,
        email: true,
        role: true,
        passwordHash: true,
        emailVerifiedAt: true,
      },
    });

    if (!user?.passwordHash) {
      await argon2.hash(dto.password, argonOptions);
      throw new UnauthorizedException('Invalid email or password');
    }

    if (!(await argon2.verify(user.passwordHash, dto.password))) {
      throw new UnauthorizedException('Invalid email or password');
    }

    if (!user.emailVerifiedAt) {
      throw new ForbiddenException('Email verification is required');
    }

    const sessionId = randomUUID();
    const tokens = await this.createTokenPair(user.id, sessionId);

    await this.prisma.authSession.create({
      data: {
        id: sessionId,
        userId: user.id,
        refreshTokenHash: this.hashToken(tokens.refreshToken),
        expiresAt: this.refreshExpiry(),
      },
    });

    return {
      payload: this.toPayload(user, tokens.accessToken),
      refreshToken: tokens.refreshToken,
    };
  }

  async loginWithGoogle(identity: GoogleIdentity): Promise<string> {
    const ticket = randomBytes(32).toString('base64url');
    const ticketHash = this.hashToken(ticket);
    const expiresAt = new Date(Date.now() + OAUTH_TICKET_TTL_SECONDS * 1000);

    await this.prisma.$transaction(async (transaction) => {
      let user = await transaction.user.findUnique({ where: { googleId: identity.googleId } });

      if (user && !user.emailVerifiedAt) {
        throw new ForbiddenException('Email verification is required');
      }

      if (!user) {
        const matchingEmail = await transaction.user.findUnique({ where: { email: identity.email } });

        if (matchingEmail) {
          if (!matchingEmail.emailVerifiedAt) {
            throw new ForbiddenException('Email verification is required');
          }
          if (matchingEmail.googleId) {
            throw new ConflictException('This account is linked to another Google account');
          }
          user = await transaction.user.update({
            where: { id: matchingEmail.id },
            data: { googleId: identity.googleId },
          });
        } else {
          user = await transaction.user.create({
            data: {
              email: identity.email,
              username: await this.createGoogleUsername(transaction, identity.email),
              googleId: identity.googleId,
              emailVerifiedAt: new Date(),
              provider: 'GOOGLE',
            },
          });
        }
      }

      await transaction.oAuthLoginTicket.create({
        data: { userId: user.id, tokenHash: ticketHash, expiresAt },
      });
    });

    return ticket;
  }

  async exchangeOAuthTicket(
    ticket: string,
    origin: string | undefined,
  ): Promise<{ payload: AuthPayload; refreshToken: string }> {
    this.assertTrustedOrigin(origin);
    if (ticket.length < 32 || ticket.length > 128) {
      throw new UnauthorizedException('OAuth ticket is invalid or expired');
    }

    const now = new Date();
    const consumed = await this.prisma.$transaction(async (transaction) => {
      const ticketRecord = await transaction.oAuthLoginTicket.findUnique({
        where: { tokenHash: this.hashToken(ticket) },
      });

      if (!ticketRecord || ticketRecord.usedAt || ticketRecord.expiresAt <= now) {
        return null;
      }

      const update = await transaction.oAuthLoginTicket.updateMany({
        where: { id: ticketRecord.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (update.count !== 1) return null;

      const user = await transaction.user.findUnique({
        where: { id: ticketRecord.userId },
        select: { id: true, username: true, email: true, role: true, emailVerifiedAt: true },
      });
      if (!user || !user.emailVerifiedAt) return null;

      const sessionId = randomUUID();
      const tokens = await this.createTokenPair(user.id, sessionId);
      await transaction.authSession.create({
        data: {
          id: sessionId,
          userId: user.id,
          refreshTokenHash: this.hashToken(tokens.refreshToken),
          expiresAt: this.refreshExpiry(),
        },
      });
      return { user, tokens };
    });

    if (!consumed) throw new UnauthorizedException('OAuth ticket is invalid or expired');
    return {
      payload: this.toPayload(consumed.user, consumed.tokens.accessToken),
      refreshToken: consumed.tokens.refreshToken,
    };
  }

  async requestPasswordReset(emailValue: string, locale: 'ru' | 'uk' | 'en'): Promise<void> {
    if (!this.resendApiKey || !this.emailFrom) {
      throw new ServiceUnavailableException('Password reset email is not configured');
    }
    const email = this.normalizeEmail(emailValue);
    const user = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) return;

    const token = randomBytes(32).toString('base64url');
    const tokenHash = this.hashToken(token);
    const expiresAt = new Date(Date.now() + this.resetTokenTtlMinutes * 60_000);
    await this.prisma.$transaction(async (transaction) => {
      await transaction.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } });
      await transaction.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt } });
    });

    try {
      await this.sendPasswordResetEmail(email, token, locale);
    } catch {
      await this.prisma.passwordResetToken.deleteMany({ where: { tokenHash, usedAt: null } });
      this.logger.error('Password reset email delivery failed');
    }
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    if (token.length < 32 || token.length > 128) {
      throw new UnauthorizedException('Password reset link is invalid or expired');
    }
    const now = new Date();
    const tokenHash = this.hashToken(token);
    const passwordHash = await argon2.hash(newPassword, argonOptions);
    const changed = await this.prisma.$transaction(async (transaction) => {
      const resetToken = await transaction.passwordResetToken.findUnique({ where: { tokenHash } });
      if (!resetToken || resetToken.usedAt || resetToken.expiresAt <= now) return false;

      const consumed = await transaction.passwordResetToken.updateMany({
        where: { id: resetToken.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) return false;

      await transaction.user.update({
        where: { id: resetToken.userId },
        data: { passwordHash, emailVerifiedAt: now },
      });
      await transaction.authSession.updateMany({
        where: { userId: resetToken.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      await transaction.passwordResetToken.updateMany({
        where: { userId: resetToken.userId, id: { not: resetToken.id }, usedAt: null },
        data: { usedAt: now },
      });
      await transaction.emailVerificationToken.updateMany({
        where: { userId: resetToken.userId, usedAt: null },
        data: { usedAt: now },
      });
      await transaction.oAuthLoginTicket.updateMany({
        where: { userId: resetToken.userId, usedAt: null },
        data: { usedAt: now },
      });
      return true;
    });

    if (!changed) throw new UnauthorizedException('Password reset link is invalid or expired');
  }

  async refresh(refreshToken: string | undefined, origin: string | undefined): Promise<{
    payload: AuthPayload;
    refreshToken: string;
  }> {
    this.assertTrustedOrigin(origin);

    if (!refreshToken) {
      throw new UnauthorizedException('Refresh session is missing');
    }

    const claims = await this.verifyRefreshToken(refreshToken);
    const session = await this.prisma.authSession.findUnique({
      where: { id: claims.sid },
      include: { user: true },
    });
    const now = new Date();

    if (
      !session ||
      session.userId !== claims.sub ||
      session.revokedAt ||
      session.expiresAt <= now
    ) {
      throw new UnauthorizedException('Refresh session is invalid or expired');
    }

    if (!session.user.emailVerifiedAt) {
      await this.prisma.authSession.updateMany({
        where: { id: session.id, userId: session.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      throw new UnauthorizedException('Email verification is required');
    }

    const currentHash = this.hashToken(refreshToken);
    if (!this.equalHashes(session.refreshTokenHash, currentHash)) {
      await this.prisma.authSession.updateMany({
        where: { id: session.id, userId: session.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      throw new UnauthorizedException('Refresh token reuse detected');
    }

    const tokens = await this.createTokenPair(session.userId, session.id);
    const nextHash = this.hashToken(tokens.refreshToken);
    const nextExpiry = this.refreshExpiry();
    const rotation = await this.prisma.authSession.updateMany({
      where: {
        id: session.id,
        userId: session.userId,
        refreshTokenHash: currentHash,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { refreshTokenHash: nextHash, expiresAt: nextExpiry },
    });

    if (rotation.count !== 1) {
      throw new UnauthorizedException('Refresh session has already been rotated');
    }

    return {
      payload: this.toPayload(session.user, tokens.accessToken),
      refreshToken: tokens.refreshToken,
    };
  }

  async logout(refreshToken: string | undefined, origin: string | undefined): Promise<void> {
    if (!refreshToken) {
      return;
    }

    this.assertTrustedOrigin(origin);
    const claims = await this.verifyRefreshTokenOrNull(refreshToken);

    if (claims) {
      await this.prisma.authSession.updateMany({
        where: { id: claims.sid, userId: claims.sub, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
  }

  async getCurrentUser(userId: string, sessionId: string): Promise<AuthenticatedUser> {
    const session = await this.prisma.authSession.findUnique({
      where: { id: sessionId },
      include: {
        user: { select: { id: true, username: true, email: true, role: true, emailVerifiedAt: true } },
      },
    });

    if (
      !session ||
      session.userId !== userId ||
      session.revokedAt ||
      session.expiresAt <= new Date()
    ) {
      throw new UnauthorizedException();
    }

    if (!session.user.emailVerifiedAt) {
      throw new ForbiddenException('Email verification is required');
    }

    return session.user;
  }

  private async verifyRefreshToken(token: string): Promise<RefreshClaims> {
    const claims = await this.verifyRefreshTokenOrNull(token);

    if (!claims) {
      throw new UnauthorizedException('Refresh token is invalid or expired');
    }

    return claims;
  }

  private async verifyRefreshTokenOrNull(token: string): Promise<RefreshClaims | null> {
    try {
      const payload = await this.jwt.verifyAsync<Record<string, unknown>>(token, {
        secret: this.refreshSecret,
        issuer: AUTH_ISSUER,
        audience: AUTH_AUDIENCE,
        algorithms: ['HS256'],
      });

      if (
        typeof payload.sub !== 'string' ||
        typeof payload.sid !== 'string' ||
        payload.tokenUse !== 'refresh'
      ) {
        return null;
      }

      return { sub: payload.sub, sid: payload.sid, tokenUse: 'refresh' };
    } catch {
      return null;
    }
  }

  private async createTokenPair(userId: string, sessionId: string): Promise<TokenPair> {
    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(
        { sub: userId, sid: sessionId, tokenUse: 'access', jti: randomUUID() },
        {
          secret: this.accessSecret,
          expiresIn: this.accessTokenTtlSeconds,
          issuer: AUTH_ISSUER,
          audience: AUTH_AUDIENCE,
          algorithm: 'HS256',
        },
      ),
      this.jwt.signAsync(
        { sub: userId, sid: sessionId, tokenUse: 'refresh', jti: randomUUID() },
        {
          secret: this.refreshSecret,
          expiresIn: this.refreshTokenTtlSeconds,
          issuer: AUTH_ISSUER,
          audience: AUTH_AUDIENCE,
          algorithm: 'HS256',
        },
      ),
    ]);

    return { accessToken, refreshToken };
  }

  private toPayload(
    user: AuthenticatedUser,
    accessToken: string,
  ): AuthPayload {
    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: this.accessTokenTtlSeconds,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role,
      },
    };
  }

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private normalizeUsername(username: string): string {
    return username.trim().toLowerCase();
  }

  private async createGoogleUsername(
    transaction: Prisma.TransactionClient,
    email: string,
  ): Promise<string> {
    const base = this.normalizeUsername(email.split('@')[0] ?? 'google').replace(/[^a-z0-9_.-]/g, '').slice(0, 38) || 'google';
    let username = base;
    let suffix = 1;
    while (await transaction.user.findUnique({ where: { username }, select: { id: true } })) {
      username = `${base.slice(0, 45)}_${suffix}`;
      suffix += 1;
    }
    return username;
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private equalHashes(first: string, second: string): boolean {
    return timingSafeEqual(Buffer.from(first, 'hex'), Buffer.from(second, 'hex'));
  }

  private refreshExpiry(): Date {
    return new Date(Date.now() + this.refreshTokenTtlSeconds * 1000);
  }

  private assertTrustedOrigin(origin: string | undefined): void {
    if (!origin || !this.allowedWebOrigins.has(origin)) {
      throw new ForbiddenException('Request origin is not allowed');
    }
  }

  private async sendPasswordResetEmail(
    email: string,
    token: string,
    locale: 'ru' | 'uk' | 'en',
  ): Promise<void> {
    const resetUrl = new URL(`/${locale}/reset-password`, this.webOrigin);
    resetUrl.hash = `token=${token}`;
    const copy = {
      ru: {
        subject: 'Сброс пароля NutriLog',
        intro: 'Чтобы задать новый пароль NutriLog, перейдите по ссылке:',
        action: 'Задать новый пароль',
        expiry: `Ссылка действует ${this.resetTokenTtlMinutes} минут.`,
        ignore: 'Если вы не запрашивали сброс, проигнорируйте письмо.',
      },
      uk: {
        subject: 'Скидання пароля NutriLog',
        intro: 'Щоб установити новий пароль NutriLog, перейдіть за посиланням:',
        action: 'Установити новий пароль',
        expiry: `Посилання діє ${this.resetTokenTtlMinutes} хвилин.`,
        ignore: 'Якщо ви не запитували скидання, проігноруйте цей лист.',
      },
      en: {
        subject: 'Reset your NutriLog password',
        intro: 'Follow this link to choose a new NutriLog password:',
        action: 'Choose a new password',
        expiry: `This link expires in ${this.resetTokenTtlMinutes} minutes.`,
        ignore: 'If you did not request this, you can ignore this email.',
      },
    }[locale];
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: this.emailFrom,
        to: [email],
        subject: copy.subject,
        html: `<p>${copy.intro}</p><p><a href="${resetUrl.toString()}">${copy.action}</a></p><p>${copy.expiry} ${copy.ignore}</p>`,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new ServiceUnavailableException('Password reset email could not be delivered');
    }
  }

  private assertEmailDeliveryConfigured(): void {
    if (!this.resendApiKey || !this.emailFrom) {
      throw new ServiceUnavailableException('Email delivery is not configured');
    }
  }

  private async createEmailVerificationToken(userId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    await this.prisma.emailVerificationToken.create({
      data: {
        userId,
        tokenHash: this.hashToken(token),
        expiresAt: new Date(now.getTime() + this.emailVerificationTtlMinutes * 60_000),
      },
    });
    return token;
  }

  private async sendEmailVerification(
    email: string,
    token: string,
    locale: 'ru' | 'uk' | 'en',
    origin?: string,
  ): Promise<void> {
    const verificationUrl = new URL(`/${locale}/verify-email`, this.resolveEmailOrigin(origin));
    verificationUrl.hash = `token=${token}`;
    const copy = {
      ru: {
        subject: 'Подтвердите почту NutriLog',
        intro: 'Чтобы завершить регистрацию и задать пароль, подтвердите адрес электронной почты:',
        action: 'Подтвердить почту',
        expiry: `Ссылка действует ${this.emailVerificationTtlMinutes} минут.`,
        ignore: 'Если вы не создавали аккаунт, проигнорируйте это письмо.',
      },
      uk: {
        subject: 'Підтвердьте пошту NutriLog',
        intro: 'Щоб завершити реєстрацію та встановити пароль, підтвердьте адресу електронної пошти:',
        action: 'Підтвердити пошту',
        expiry: `Посилання діє ${this.emailVerificationTtlMinutes} хвилин.`,
        ignore: 'Якщо ви не створювали обліковий запис, проігноруйте цей лист.',
      },
      en: {
        subject: 'Verify your NutriLog email',
        intro: 'Verify your email address to finish creating your account and set a password:',
        action: 'Verify email',
        expiry: `This link expires in ${this.emailVerificationTtlMinutes} minutes.`,
        ignore: 'If you did not create this account, you can ignore this email.',
      },
    }[locale];
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: this.emailFrom,
        to: [email],
        subject: copy.subject,
        html: `<p>${copy.intro}</p><p><a href="${verificationUrl.toString()}">${copy.action}</a></p><p>${copy.expiry} ${copy.ignore}</p>`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new ServiceUnavailableException('Email verification could not be delivered');
    }
  }

  private deliverEmailVerification(
    email: string,
    token: string,
    locale: 'ru' | 'uk' | 'en',
    origin?: string,
  ): void {
    void this.sendEmailVerification(email, token, locale, origin).catch(() => {
      this.logger.error('Email verification delivery failed');
    });
  }

  private resolveEmailOrigin(origin: string | undefined): string {
    if (!origin) return this.webOrigin;
    try {
      const parsedOrigin = new URL(origin).origin;
      return parsedOrigin === origin && this.allowedWebOrigins.has(parsedOrigin)
        ? parsedOrigin
        : this.webOrigin;
    } catch {
      return this.webOrigin;
    }
  }

  private getSecret(config: ConfigService, name: string): string {
    const secret = config.getOrThrow<string>(name);

    if (Buffer.byteLength(secret, 'utf8') < 32) {
      throw new Error(`${name} must contain at least 32 bytes`);
    }

    return secret;
  }

  private getPositiveInteger(config: ConfigService, name: string, fallback: number): number {
    const configured = config.get<string>(name);
    const value = configured ? Number(configured) : fallback;

    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }

    return value;
  }
}
