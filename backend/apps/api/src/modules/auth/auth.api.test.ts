import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import { TenantModel } from '../tenant/tenant.model.js';
import { TenantService } from '../tenant/tenant.service.js';
import { AuthService, MongooseOtpRepository } from './auth.service.js';
import { createAuthRouter } from './auth.routes.js';
import { OtpModel } from './otp.model.js';
import type { OtpDeliveryPayload, OtpProvider } from './otp.provider.js';

class CapturingOtpProvider implements OtpProvider {
  readonly sent: OtpDeliveryPayload[] = [];

  async sendOtp(payload: OtpDeliveryPayload): Promise<void> {
    this.sent.push(payload);
  }

  latestCodeFor(phone: string): string {
    const match = [...this.sent].reverse().find((item) => item.phone === phone);
    if (!match) {
      throw new Error(`No OTP captured for ${phone}`);
    }
    return match.code;
  }
}

describe('Auth API (/api/auth)', () => {
  let mongod: MongoMemoryServer;
  let otpProvider: CapturingOtpProvider;
  let app: express.Express;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await OtpModel.deleteMany({});
    await TenantModel.deleteMany({});

    otpProvider = new CapturingOtpProvider();
    const authService = new AuthService(
      new MongooseOtpRepository(),
      otpProvider,
      new TenantService(),
    );

    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use(
      '/api/auth',
      createAuthRouter({
        authService,
        requestOtpMax: 20,
        verifyOtpMax: 20,
      }),
    );
  });

  it('completes owner OTP login, creates business on first login, onboards, and refreshes tokens', async () => {
    const reqOtp = await request(app)
      .post('/api/auth/request-otp')
      .send({ phone: '+92 300 1234567', role: 'owner' });

    expect(reqOtp.status).toBe(200);
    expect(reqOtp.body.code).toBeUndefined();

    const otpCode = otpProvider.latestCodeFor('03001234567');

    const verify = await request(app)
      .post('/api/auth/verify-otp')
      .send({ phone: '0300-1234567', role: 'owner', code: otpCode });

    expect(verify.status).toBe(200);
    expect(verify.body.accessToken).toBeTruthy();
    expect(verify.body.refreshToken).toBeTruthy();
    expect(verify.body.tenant.isNew).toBe(true);
    expect(verify.body.tenant.onboarded).toBe(false);

    const { accessToken, refreshToken } = verify.body;

    // Complete onboarding (language + spoken business name)
    const onboard = await request(app)
      .post('/api/auth/onboarding')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ language: 'pan', businessName: 'بسم اللہ جنرل سٹور' });

    expect(onboard.status).toBe(200);
    expect(onboard.body.tenant.onboarded).toBe(true);
    expect(onboard.body.tenant.language).toBe('pan');
    expect(onboard.body.tenant.businessName).toBe('بسم اللہ جنرل سٹور');

    // /me ignores forged x-tenant-id header
    const me = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('x-tenant-id', 'forged-tenant-id');

    expect(me.status).toBe(200);
    expect(me.body.user.tenantId).toBe(verify.body.tenant.id);
    expect(me.body.tenant.onboarded).toBe(true);

    // Refresh token flow
    const refreshed = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken });

    expect(refreshed.status).toBe(200);
    expect(refreshed.body.accessToken).toBeTruthy();
    expect(refreshed.body.refreshToken).toBeTruthy();

    // Second login returns existing tenant (isNew: false)
    await request(app)
      .post('/api/auth/request-otp')
      .send({ phone: '03001234567', role: 'owner' });
    const secondCode = otpProvider.latestCodeFor('03001234567');

    const secondVerify = await request(app)
      .post('/api/auth/verify-otp')
      .send({ phone: '03001234567', role: 'owner', code: secondCode });

    expect(secondVerify.status).toBe(200);
    expect(secondVerify.body.tenant.isNew).toBe(false);
    expect(secondVerify.body.tenant.id).toBe(verify.body.tenant.id);
  });

  it('allows customer OTP login and blocks customer from owner-only onboarding route', async () => {
    await request(app)
      .post('/api/auth/request-otp')
      .send({ phone: '03211234567', role: 'customer' });

    const code = otpProvider.latestCodeFor('03211234567');
    const verify = await request(app)
      .post('/api/auth/verify-otp')
      .send({ phone: '03211234567', role: 'customer', code });

    expect(verify.status).toBe(200);
    expect(verify.body.user.role).toBe('customer');

    const onboardAttempt = await request(app)
      .post('/api/auth/onboarding')
      .set('Authorization', `Bearer ${verify.body.accessToken}`)
      .send({ language: 'urd', businessName: 'Unauthorized Shop' });

    expect(onboardAttempt.status).toBe(403);
    expect(onboardAttempt.body.code).toBe('FORBIDDEN');
  });

  it('enforces rate limiting on /request-otp', async () => {
    const limitedApp = express();
    limitedApp.use(express.json());
    limitedApp.use(requestIdMiddleware);
    limitedApp.use(
      '/api/auth',
      createAuthRouter({
        authService: new AuthService(
          new MongooseOtpRepository(),
          otpProvider,
          new TenantService(),
        ),
        requestOtpMax: 2,
      }),
    );

    const r1 = await request(limitedApp)
      .post('/api/auth/request-otp')
      .send({ phone: '03331234567', role: 'owner' });
    const r2 = await request(limitedApp)
      .post('/api/auth/request-otp')
      .send({ phone: '03331234567', role: 'owner' });
    const r3 = await request(limitedApp)
      .post('/api/auth/request-otp')
      .send({ phone: '03331234567', role: 'owner' });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.code).toBe('RATE_LIMITED');
  });
});
