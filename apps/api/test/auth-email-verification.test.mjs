import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { AuthGuard } from '@nestjs/passport';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '../dist/generated/prisma/client.js';
import { AuthController } from '../dist/src/auth/auth.controller.js';
import { AuthService } from '../dist/src/auth/auth.service.js';
import { JwtStrategy } from '../dist/src/auth/jwt.strategy.js';
import { ProfileController } from '../dist/src/profile/profile.controller.js';
import { DiaryController } from '../dist/src/diary/diary.controller.js';
import { AUTH_AUDIENCE, AUTH_ISSUER } from '../dist/src/auth/auth.constants.js';

const accessSecret = 'a'.repeat(48);
const refreshSecret = 'b'.repeat(48);
const configValues = {
  JWT_ACCESS_SECRET: accessSecret,
  JWT_REFRESH_SECRET: refreshSecret,
  WEB_ORIGIN: 'http://localhost:3000',
  NODE_ENV: 'test',
  RESEND_API_KEY: 'test-resend-key',
  EMAIL_FROM: 'NutriLog <test@example.com>',
  EMAIL_VERIFICATION_TTL_MINUTES: '30',
};

class MemoryPrisma {
  users = [];
  verificationTokens = [];
  oauthTickets = [];
  sessions = [];
  resetTokens = [];

  constructor() {
    this.user = {
      create: async ({ data }) => {
        if (this.users.some((user) => user.email === data.email || user.username === data.username)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test',
          });
        }
        const row = {
          id: randomUUID(), username: null, email: null, passwordHash: null,
          googleId: null, emailVerifiedAt: null, role: 'USER', provider: 'LOCAL',
          createdAt: new Date(), updatedAt: new Date(), ...data,
        };
        this.users.push(row);
        return { ...row };
      },
      findUnique: async ({ where }) => {
        const row = this.users.find((user) => this.matches(user, where));
        return row ? { ...row } : null;
      },
      update: async ({ where, data }) => {
        const row = this.users.find((user) => this.matches(user, where));
        if (!row) throw new Error('Test fixture user not found');
        Object.assign(row, data, { updatedAt: new Date() });
        return { ...row };
      },
    };
    this.emailVerificationToken = {
      create: async ({ data }) => {
        const row = { id: randomUUID(), usedAt: null, createdAt: new Date(), ...data };
        this.verificationTokens.push(row);
        return { ...row };
      },
      findUnique: async ({ where }) => {
        const row = this.verificationTokens.find((token) => this.matches(token, where));
        return row ? { ...row, user: { ...this.users.find((user) => user.id === row.userId) } } : null;
      },
      deleteMany: async ({ where }) => this.deleteMany(this.verificationTokens, where),
      updateMany: async ({ where, data }) => this.updateMany(this.verificationTokens, where, data),
    };
    this.oAuthLoginTicket = {
      create: async ({ data }) => {
        const row = { id: randomUUID(), usedAt: null, ...data };
        this.oauthTickets.push(row);
        return { ...row };
      },
      findUnique: async ({ where }) => {
        const row = this.oauthTickets.find((ticket) => this.matches(ticket, where));
        return row ? { ...row } : null;
      },
      updateMany: async ({ where, data }) => this.updateMany(this.oauthTickets, where, data),
    };
    this.authSession = {
      create: async ({ data }) => {
        const row = { revokedAt: null, ...data };
        this.sessions.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => this.updateMany(this.sessions, where, data),
      findUnique: async ({ where }) => {
        const session = this.sessions.find((row) => this.matches(row, where));
        if (!session) return null;
        return { ...session, user: { ...this.users.find((row) => row.id === session.userId) } };
      },
    };
    this.passwordResetToken = {
      updateMany: async ({ where, data }) => this.updateMany(this.resetTokens, where, data),
    };
  }

  async $transaction(callback) {
    return callback(this);
  }

  matches(row, where) {
    return Object.entries(where).every(([key, condition]) => {
      if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
        if ('gt' in condition) return row[key] > condition.gt;
        if ('not' in condition) return row[key] !== condition.not;
      }
      return row[key] === condition;
    });
  }

  updateMany(rows, where, data) {
    const matching = rows.filter((row) => this.matches(row, where));
    for (const row of matching) Object.assign(row, data);
    return Promise.resolve({ count: matching.length });
  }

  deleteMany(rows, where) {
    const remaining = rows.filter((row) => !this.matches(row, where));
    const count = rows.length - remaining.length;
    rows.splice(0, rows.length, ...remaining);
    return Promise.resolve({ count });
  }
}

const mailRequests = [];
const originalFetch = globalThis.fetch;
let resendStatus = 200;
before(() => {
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('https://api.resend.com/')) {
      mailRequests.push(JSON.parse(init.body));
      return new globalThis.Response('{}', { status: resendStatus });
    }
    return originalFetch(input, init);
  };
});
after(() => {
  globalThis.fetch = originalFetch;
});

function fixture() {
  const prisma = new MemoryPrisma();
  const config = {
    get: (key) => configValues[key],
    getOrThrow: (key) => {
      if (!configValues[key]) throw new Error(`Missing config: ${key}`);
      return configValues[key];
    },
  };
  const service = new AuthService(prisma, new JwtService(), config);
  return { prisma, service, config };
}

function emailedToken(request) {
  const match = request.html.match(/#token=([A-Za-z0-9_-]+)/);
  assert.ok(match, 'verification URL should contain the one-time token in its fragment');
  return match[1];
}

function localUser(prisma, overrides = {}) {
  const user = {
    id: randomUUID(), username: 'existing-user', email: 'victim@example.com',
    passwordHash: null, googleId: null, emailVerifiedAt: null, role: 'USER',
    provider: 'LOCAL', createdAt: new Date(), updatedAt: new Date(), ...overrides,
  };
  prisma.users.push(user);
  return user;
}

test('attacker pre-registering a victim email cannot take over the Google identity', async () => {
  const { prisma, service } = fixture();
  const start = mailRequests.length;
  await service.register({ username: 'attacker-name', email: 'victim@example.com', password: 'attacker-chosen-password' });
  const account = prisma.users[0];
  const sent = mailRequests[start];

  assert.equal(account.passwordHash, null, 'the unverified registration must not store the attacker password');
  assert.equal(account.emailVerifiedAt, null);
  assert.notEqual(prisma.verificationTokens[0].tokenHash, emailedToken(sent));
  await assert.rejects(
    service.loginWithGoogle({ googleId: 'google-victim', email: 'victim@example.com' }),
    { status: 403 },
  );
  assert.equal(account.googleId, null);
  assert.equal(prisma.oauthTickets.length, 0);

  const verificationStart = mailRequests.length;
  await service.requestEmailVerification('victim@example.com', 'en');
  const verified = await service.verifyEmail(emailedToken(mailRequests[verificationStart]), 'victim-chosen-password');
  const googleTicket = await service.loginWithGoogle({ googleId: 'google-victim', email: 'victim@example.com' });
  const googleSession = await service.exchangeOAuthTicket(googleTicket, 'http://localhost:3000');
  assert.equal(verified.payload.user.id, account.id);
  assert.equal(googleSession.payload.user.id, account.id);
  assert.equal(account.googleId, 'google-victim');
});

test('an existing unverified local account is never silently linked', async () => {
  const { prisma, service } = fixture();
  const account = localUser(prisma, { passwordHash: 'legacy-attacker-controlled-hash' });

  await assert.rejects(
    service.loginWithGoogle({ googleId: 'google-victim', email: account.email }),
    { status: 403 },
  );
  assert.equal(account.googleId, null);
  assert.equal(prisma.oauthTickets.length, 0);
});

test('duplicate registration does not reveal whether an email or username exists', async () => {
  const { prisma, service } = fixture();
  const existing = localUser(prisma);
  const sentBefore = mailRequests.length;
  const controller = new AuthController(service);

  const duplicateEmailResponse = await controller.register({ username: 'new-username', email: existing.email }, undefined);
  const duplicateUsernameResponse = await controller.register({ username: existing.username, email: 'new@example.com' }, undefined);
  const newEmailResponse = await controller.register({ username: 'fresh-user', email: 'fresh@example.com' }, undefined);
  assert.deepEqual(duplicateEmailResponse, newEmailResponse);
  assert.deepEqual(duplicateUsernameResponse, newEmailResponse);
  assert.equal(mailRequests.length, sentBefore + 1, 'only the new registration should send verification mail');
  assert.equal(prisma.users.length, 2, 'only the new registration should create an account');
});

test('verification resend keeps a generic response when Resend is unavailable', async () => {
  const { service, prisma } = fixture();
  const account = localUser(prisma);
  const controller = new AuthController(service);
  resendStatus = 503;
  try {
    const failedDeliveryResponse = await controller.requestEmailVerification({ email: account.email, locale: 'en' }, undefined);
    const unknownEmailResponse = await controller.requestEmailVerification({ email: 'unknown@example.com', locale: 'en' }, undefined);
    assert.deepEqual(failedDeliveryResponse, unknownEmailResponse);
  } finally {
    resendStatus = 200;
  }
});

test('a verified local account can be linked to its matching verified Google identity', async () => {
  const { prisma, service } = fixture();
  const account = localUser(prisma, { emailVerifiedAt: new Date() });
  const ticket = await service.loginWithGoogle({ googleId: 'google-verified', email: account.email });
  const result = await service.exchangeOAuthTicket(ticket, 'http://localhost:3000');

  assert.equal(account.googleId, 'google-verified');
  assert.equal(result.payload.user.id, account.id);
  assert.equal(prisma.sessions.length, 1);
});

test('Google-only accounts register and can complete subsequent logins', async () => {
  const { prisma, service } = fixture();
  const identity = { googleId: 'google-only-id', email: 'google-only@example.com' };
  const firstTicket = await service.loginWithGoogle(identity);
  const firstSession = await service.exchangeOAuthTicket(firstTicket, 'http://localhost:3000');
  const secondTicket = await service.loginWithGoogle(identity);
  const secondSession = await service.exchangeOAuthTicket(secondTicket, 'http://localhost:3000');

  assert.equal(prisma.users.length, 1);
  assert.ok(prisma.users[0].emailVerifiedAt instanceof Date);
  assert.equal(firstSession.payload.user.id, secondSession.payload.user.id);
  assert.equal(prisma.sessions.length, 2);
});

test('verification tokens expire and a valid token can only be used once', async () => {
  const expired = fixture();
  const firstStart = mailRequests.length;
  await expired.service.register({ username: 'expired-user', email: 'expired@example.com' });
  const expiredToken = emailedToken(mailRequests[firstStart]);
  expired.prisma.verificationTokens[0].expiresAt = new Date(Date.now() - 1000);
  await assert.rejects(expired.service.verifyEmail(expiredToken, 'long-enough-password'), { status: 401 });
  assert.equal(expired.prisma.users[0].emailVerifiedAt, null);

  const valid = fixture();
  const secondStart = mailRequests.length;
  await valid.service.register({ username: 'valid-user', email: 'valid@example.com' });
  const token = emailedToken(mailRequests[secondStart]);
  const result = await valid.service.verifyEmail(token, 'long-enough-password');
  assert.equal(result.payload.user.id, valid.prisma.users[0].id);
  assert.ok(valid.prisma.users[0].emailVerifiedAt instanceof Date);
  assert.ok(valid.prisma.users[0].passwordHash);
  await assert.rejects(valid.service.verifyEmail(token, 'another-long-password'), { status: 401 });
  assert.equal(valid.prisma.sessions.length, 1);
});

test('unverified users receive 403 from protected profile and diary endpoints', async () => {
  const { prisma, service, config } = fixture();
  const account = localUser(prisma);
  const session = {
    id: randomUUID(), userId: account.id, revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000), refreshTokenHash: '0'.repeat(64),
  };
  prisma.sessions.push(session);
  new JwtStrategy(config, service);
  const accessToken = await new JwtService().signAsync(
    { sub: account.id, sid: session.id, tokenUse: 'access' },
    { secret: accessSecret, expiresIn: '5m', issuer: AUTH_ISSUER, audience: AUTH_AUDIENCE, algorithm: 'HS256' },
  );
  const Guard = AuthGuard('jwt');
  const authorization = `Bearer ${accessToken}`;
  const routeContexts = [
    { controller: ProfileController, handler: ProfileController.prototype.get },
    { controller: DiaryController, handler: DiaryController.prototype.get },
  ];

  for (const route of routeContexts) {
    assert.ok(Reflect.getMetadata('__guards__', route.controller)?.length, 'endpoint controller must retain its JWT guard');
    const request = { headers: { authorization } };
    const context = {
      getClass: () => route.controller,
      getHandler: () => route.handler,
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}), getNext: () => () => {} }),
    };
    await assert.rejects(new Guard().canActivate(context), { status: 403 });
  }
});
