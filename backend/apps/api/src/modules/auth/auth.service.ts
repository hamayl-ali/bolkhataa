import type { LanguageCode } from '@bolkhata/shared';
import type { UserRole } from '../../core/tenantContext.js';
import { normalizePhone, TenantService, type TenantRecord } from '../tenant/tenant.service.js';
import { signTokenPair, verifyRefreshToken, type TokenPair } from './jwt.service.js';
import { generateOtpCode, hashOtpCode, OtpModel, verifyOtpHash } from './otp.model.js';
import { createDefaultOtpProvider, type OtpProvider } from './otp.provider.js';

export const OTP_TTL_MS = 5 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;

export interface OtpRecord {
  readonly phone: string;
  readonly role: UserRole;
  readonly codeHash: string;
  readonly attempts: number;
  readonly expiresAt: Date;
}

export interface OtpRepository {
  upsert(record: OtpRecord): Promise<void>;
  findByPhoneAndRole(phone: string, role: UserRole): Promise<OtpRecord | null>;
  incrementAttempts(phone: string, role: UserRole): Promise<number>;
  deleteByPhoneAndRole(phone: string, role: UserRole): Promise<void>;
}

export class MongooseOtpRepository implements OtpRepository {
  async upsert(record: OtpRecord): Promise<void> {
    await OtpModel.findOneAndUpdate(
      { phone: record.phone, role: record.role },
      {
        $set: {
          codeHash: record.codeHash,
          attempts: record.attempts,
          expiresAt: record.expiresAt,
        },
      },
      { upsert: true, new: true },
    );
  }

  async findByPhoneAndRole(phone: string, role: UserRole): Promise<OtpRecord | null> {
    const doc = await OtpModel.findOne({ phone, role }).lean();
    if (!doc) {
      return null;
    }
    return {
      phone: doc.phone,
      role: doc.role,
      codeHash: doc.codeHash,
      attempts: doc.attempts,
      expiresAt: doc.expiresAt,
    };
  }

  async incrementAttempts(phone: string, role: UserRole): Promise<number> {
    const doc = await OtpModel.findOneAndUpdate(
      { phone, role },
      { $inc: { attempts: 1 } },
      { new: true },
    ).lean();
    return doc?.attempts ?? OTP_MAX_ATTEMPTS;
  }

  async deleteByPhoneAndRole(phone: string, role: UserRole): Promise<void> {
    await OtpModel.deleteOne({ phone, role });
  }
}

export class AuthError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface RequestOtpResult {
  readonly message: string;
  readonly expiresAt: string;
  readonly devOtp?: string;
}

export interface VerifyOtpResult extends TokenPair {
  readonly user: {
    readonly userId: string;
    readonly tenantId: string;
    readonly role: UserRole;
    readonly phone: string;
  };
  readonly tenant?: {
    readonly id: string;
    readonly businessName: string;
    readonly language: LanguageCode;
    readonly onboarded: boolean;
    readonly isNew: boolean;
  };
}

export class AuthService {
  constructor(
    private readonly otpRepo: OtpRepository = new MongooseOtpRepository(),
    private readonly otpProvider: OtpProvider = createDefaultOtpProvider(),
    private readonly tenantService: TenantService = new TenantService(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async requestOtp(input: {
    phone: string;
    role: UserRole;
    requestId?: string;
  }): Promise<RequestOtpResult> {
    const phone = normalizePhone(input.phone);
    const code = generateOtpCode();
    const codeHash = hashOtpCode(code);
    const expiresAt = new Date(this.now().getTime() + OTP_TTL_MS);

    await this.otpRepo.upsert({
      phone,
      role: input.role,
      codeHash,
      attempts: 0,
      expiresAt,
    });

    await this.otpProvider.sendOtp({
      phone,
      code,
      expiresAt,
      requestId: input.requestId,
    });

    return {
      message: 'OTP sent successfully',
      expiresAt: expiresAt.toISOString(),
      ...(process.env.NODE_ENV !== 'production' ? { devOtp: code } : {}),
    };
  }

  async verifyOtp(input: {
    phone: string;
    role: UserRole;
    code: string;
  }): Promise<VerifyOtpResult> {
    const phone = normalizePhone(input.phone);
    const record = await this.otpRepo.findByPhoneAndRole(phone, input.role);

    if (!record) {
      throw new AuthError('OTP_NOT_FOUND', 'No active OTP found for this phone number', 400);
    }

    if (record.expiresAt.getTime() <= this.now().getTime()) {
      await this.otpRepo.deleteByPhoneAndRole(phone, input.role);
      throw new AuthError('OTP_EXPIRED', 'OTP has expired. Please request a new one', 400);
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await this.otpRepo.deleteByPhoneAndRole(phone, input.role);
      throw new AuthError(
        'OTP_MAX_ATTEMPTS',
        'Maximum OTP verification attempts exceeded. Please request a new OTP',
        429,
      );
    }

    const isValid = verifyOtpHash(input.code, record.codeHash);
    if (!isValid) {
      const nextAttempts = await this.otpRepo.incrementAttempts(phone, input.role);
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        await this.otpRepo.deleteByPhoneAndRole(phone, input.role);
        throw new AuthError(
          'OTP_MAX_ATTEMPTS',
          'Maximum OTP verification attempts exceeded. Please request a new OTP',
          429,
        );
      }
      throw new AuthError('OTP_INVALID', 'Invalid OTP code', 401);
    }

    await this.otpRepo.deleteByPhoneAndRole(phone, input.role);

    if (input.role === 'owner') {
      const { tenant, isNew } = await this.tenantService.findOrCreateByPhone(phone);
      const user = {
        userId: tenant.id,
        tenantId: tenant.id,
        role: 'owner' as const,
        phone,
      };
      const tokens = signTokenPair(user);

      return {
        ...tokens,
        user,
        tenant: {
          id: tenant.id,
          businessName: tenant.businessName,
          language: tenant.language,
          onboarded: tenant.onboarded,
          isNew,
        },
      };
    }

    const customerKey = `customer:${phone}`;
    const user = {
      userId: customerKey,
      tenantId: customerKey,
      role: 'customer' as const,
      phone,
    };
    const tokens = signTokenPair(user);

    return {
      ...tokens,
      user,
    };
  }

  async refreshTokens(refreshToken: string): Promise<TokenPair> {
    try {
      const payload = verifyRefreshToken(refreshToken);
      return signTokenPair({
        userId: payload.userId,
        tenantId: payload.tenantId,
        role: payload.role,
        phone: payload.phone,
      });
    } catch {
      throw new AuthError('INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token', 401);
    }
  }

  async completeOnboarding(
    tenantId: string,
    input: { language: LanguageCode; businessName: string },
  ): Promise<TenantRecord> {
    return this.tenantService.completeOnboarding(tenantId, input);
  }

  async getTenantProfile(tenantId: string): Promise<TenantRecord | null> {
    return this.tenantService.findById(tenantId);
  }
}
