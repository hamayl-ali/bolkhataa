import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { LanguageCode } from '@bolkhata/shared';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { getTenantContext, type UserRole } from '../../core/tenantContext.js';
import {
  TenantService,
  type TenantRecord,
  type TenantRepository,
} from '../tenant/tenant.service.js';
import {
  AuthError,
  AuthService,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  type OtpRecord,
  type OtpRepository,
} from './auth.service.js';
import {
  signAccessToken,
  signRefreshToken,
  signTokenPair,
  verifyAccessToken,
  verifyRefreshToken,
} from './jwt.service.js';
import { generateOtpCode, hashOtpCode, verifyOtpHash } from './otp.model.js';
import type { OtpDeliveryPayload, OtpProvider } from './otp.provider.js';

class InMemoryOtpRepository implements OtpRepository {
  private readonly store = new Map<string, OtpRecord>();

  private key(phone: string, role: UserRole): string {
    return `${role}:${phone}`;
  }

  async upsert(record: OtpRecord): Promise<void> {
    this.store.set(this.key(record.phone, record.role), { ...record });
  }

  async findByPhoneAndRole(phone: string, role: UserRole): Promise<OtpRecord | null> {
    return this.store.get(this.key(phone, role)) ?? null;
  }

  async incrementAttempts(phone: string, role: UserRole): Promise<number> {
    const k = this.key(phone, role);
    const existing = this.store.get(k);
    if (!existing) {
      return OTP_MAX_ATTEMPTS;
    }
    const next = existing.attempts + 1;
    this.store.set(k, { ...existing, attempts: next });
    return next;
  }

  async deleteByPhoneAndRole(phone: string, role: UserRole): Promise<void> {
    this.store.delete(this.key(phone, role));
  }
}

class InMemoryTenantRepository implements TenantRepository {
  private readonly store = new Map<string, TenantRecord>();
  private seq = 0;

  async findByPhone(phone: string): Promise<TenantRecord | null> {
    for (const r of this.store.values()) {
      if (r.phone === phone) return r;
    }
    return null;
  }

  async findById(id: string): Promise<TenantRecord | null> {
    return this.store.get(id) ?? null;
  }

  async create(input: {
    phone: string;
    businessName?: string;
    language?: LanguageCode;
  }): Promise<TenantRecord> {
    this.seq += 1;
    const now = new Date();
    const record: TenantRecord = {
      id: `tenant-${this.seq}`,
      phone: input.phone,
      businessName: input.businessName ?? '',
      language: input.language ?? 'urd',
      onboarded: false,
      createdAt: now,
      updatedAt: now,
    };
    this.store.set(record.id, record);
    return record;
  }

  async updateOnboarding(
    id: string,
    input: { language: LanguageCode; businessName: string },
  ): Promise<TenantRecord | null> {
    const existing = this.store.get(id);
    if (!existing) return null;
    const updated: TenantRecord = {
      ...existing,
      language: input.language,
      businessName: input.businessName,
      onboarded: true,
      updatedAt: new Date(),
    };
    this.store.set(id, updated);
    return updated;
  }
}

class CaptureOtpProvider implements OtpProvider {
  lastPayload?: OtpDeliveryPayload;
  async sendOtp(payload: OtpDeliveryPayload): Promise<void> {
    this.lastPayload = payload;
  }
}

describe('OTP crypto helpers', () => {
  it('generates 6-digit numeric OTP codes', () => {
    for (let i = 0; i < 20; i += 1) {
      expect(generateOtpCode()).toMatch(/^\d{6}$/);
    }
  });

  it('hashes OTP with random salt and verifies in constant time', () => {
    const hash1 = hashOtpCode('123456');
    const hash2 = hashOtpCode('123456');

    expect(hash1).not.toBe(hash2);
    expect(verifyOtpHash('123456', hash1)).toBe(true);
    expect(verifyOtpHash('123456', hash2)).toBe(true);
    expect(verifyOtpHash('654321', hash1)).toBe(false);
    expect(verifyOtpHash('123456', 'malformed-hash')).toBe(false);
  });
});

describe('JWT service', () => {
  const claims = {
    userId: 'tenant-1',
    tenantId: 'tenant-1',
    role: 'owner' as const,
    phone: '03001234567',
  };

  it('signs and verifies access and refresh tokens separately', () => {
    const pair = signTokenPair(claims);
    const access = verifyAccessToken(pair.accessToken);
    const refresh = verifyRefreshToken(pair.refreshToken);

    expect(access.tenantId).toBe('tenant-1');
    expect(access.tokenType).toBe('access');
    expect(refresh.tenantId).toBe('tenant-1');
    expect(refresh.tokenType).toBe('refresh');
  });

  it('rejects refresh token passed as access token and vice versa', () => {
    const accessToken = signAccessToken(claims);
    const refreshToken = signRefreshToken(claims);

    expect(() => verifyAccessToken(refreshToken)).toThrow();
    expect(() => verifyRefreshToken(accessToken)).toThrow();
  });

  it('rejects tampered tokens', () => {
    const token = signAccessToken(claims);
    const tampered = `${token.slice(0, -4)}xxxx`;
    expect(() => verifyAccessToken(tampered)).toThrow();
  });
});

describe('AuthService OTP expiry & max attempts', () => {
  it('rejects expired OTP', async () => {
    let currentTime = new Date('2026-01-01T10:00:00Z').getTime();
    const provider = new CaptureOtpProvider();
    const service = new AuthService(
      new InMemoryOtpRepository(),
      provider,
      new TenantService(new InMemoryTenantRepository()),
      () => new Date(currentTime),
    );

    await service.requestOtp({ phone: '03001234567', role: 'owner' });
    const code = provider.lastPayload!.code;

    // Advance past TTL
    currentTime += OTP_TTL_MS + 1000;

    await expect(
      service.verifyOtp({ phone: '03001234567', role: 'owner', code }),
    ).rejects.toMatchObject({ code: 'OTP_EXPIRED', statusCode: 400 });
  });

  it('locks out after max failed verification attempts', async () => {
    const provider = new CaptureOtpProvider();
    const service = new AuthService(
      new InMemoryOtpRepository(),
      provider,
      new TenantService(new InMemoryTenantRepository()),
    );

    await service.requestOtp({ phone: '03009998888', role: 'owner' });
    const correctCode = provider.lastPayload!.code;
    const wrongCode = correctCode === '000000' ? '111111' : '000000';

    for (let i = 1; i < OTP_MAX_ATTEMPTS; i += 1) {
      await expect(
        service.verifyOtp({ phone: '03009998888', role: 'owner', code: wrongCode }),
      ).rejects.toMatchObject({ code: 'OTP_INVALID', statusCode: 401 });
    }

    await expect(
      service.verifyOtp({ phone: '03009998888', role: 'owner', code: wrongCode }),
    ).rejects.toMatchObject({ code: 'OTP_MAX_ATTEMPTS', statusCode: 429 });

    // Record was purged after lockout; even correct code cannot succeed now
    await expect(
      service.verifyOtp({ phone: '03009998888', role: 'owner', code: correctCode }),
    ).rejects.toThrow(AuthError);
  });
});

describe('requireAuth & requireRole middleware', () => {
  const app = express();
  app.use(express.json());

  app.get('/owner-only', requireAuth, requireRole('owner'), (req, res) => {
    res.json({
      user: req.user,
      contextTenantId: getTenantContext()?.tenantId,
    });
  });

  app.get('/customer-only', requireAuth, requireRole('customer'), (req, res) => {
    res.json({ user: req.user });
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).get('/owner-only');
    expect(res.status).toBe(401);
  });

  it('binds AsyncLocalStorage strictly from verified JWT and ignores forged x-tenant-id', async () => {
    const token = signAccessToken({
      userId: 'tenant-A',
      tenantId: 'tenant-A',
      role: 'owner',
      phone: '03001112222',
    });

    const res = await request(app)
      .get('/owner-only')
      .set('Authorization', `Bearer ${token}`)
      .set('x-tenant-id', 'tenant-B');

    expect(res.status).toBe(200);
    expect(res.body.user.tenantId).toBe('tenant-A');
    expect(res.body.contextTenantId).toBe('tenant-A');
  });

  it('enforces RBAC roles with 403', async () => {
    const customerToken = signAccessToken({
      userId: 'customer:03005556666',
      tenantId: 'customer:03005556666',
      role: 'customer',
      phone: '03005556666',
    });

    const forbidden = await request(app)
      .get('/owner-only')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(forbidden.status).toBe(403);

    const allowed = await request(app)
      .get('/customer-only')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(allowed.status).toBe(200);
  });
});
