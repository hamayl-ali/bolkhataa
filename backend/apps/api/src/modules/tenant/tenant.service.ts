import { LANGUAGE_CODES, type LanguageCode } from '@bolkhata/shared';
import { TenantModel, type ITenant } from './tenant.model.js';

export interface TenantRecord {
  readonly id: string;
  readonly phone: string;
  readonly businessName: string;
  readonly language: LanguageCode;
  readonly onboarded: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface TenantRepository {
  findByPhone(phone: string): Promise<TenantRecord | null>;
  findById(id: string): Promise<TenantRecord | null>;
  create(input: { phone: string; businessName?: string; language?: LanguageCode }): Promise<TenantRecord>;
  updateOnboarding(
    id: string,
    input: { language: LanguageCode; businessName: string },
  ): Promise<TenantRecord | null>;
}

export class TenantError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'TenantError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const PK_MOBILE_CANONICAL = /^03\d{9}$/;

/**
 * Normalizes Pakistani mobile numbers into canonical 11-digit format `03XXXXXXXXX`.
 * Accepts `03001234567`, `0300-1234567`, `+923001234567`, `923001234567`.
 */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/[\s\-().]/g, '');
  let canonical = digits;

  if (canonical.startsWith('+92')) {
    canonical = `0${canonical.slice(3)}`;
  } else if (canonical.startsWith('92') && canonical.length === 12) {
    canonical = `0${canonical.slice(2)}`;
  }

  if (!PK_MOBILE_CANONICAL.test(canonical)) {
    throw new TenantError(
      'INVALID_PHONE',
      'Phone number must be a valid Pakistani mobile number (e.g., 03001234567 or +923001234567)',
      400,
    );
  }

  return canonical;
}

function toRecord(doc: ITenant & { _id: { toString(): string } }): TenantRecord {
  return {
    id: doc._id.toString(),
    phone: doc.phone,
    businessName: doc.businessName,
    language: doc.language,
    onboarded: doc.onboarded,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export class MongooseTenantRepository implements TenantRepository {
  async findByPhone(phone: string): Promise<TenantRecord | null> {
    const doc = await TenantModel.findOne({ phone }).lean();
    return doc ? toRecord(doc) : null;
  }

  async findById(id: string): Promise<TenantRecord | null> {
    const doc = await TenantModel.findById(id).lean();
    return doc ? toRecord(doc) : null;
  }

  async create(input: {
    phone: string;
    businessName?: string;
    language?: LanguageCode;
  }): Promise<TenantRecord> {
    const doc = await TenantModel.create({
      phone: input.phone,
      businessName: input.businessName ?? '',
      language: input.language ?? 'urd',
      onboarded: false,
    });
    return toRecord(doc);
  }

  async updateOnboarding(
    id: string,
    input: { language: LanguageCode; businessName: string },
  ): Promise<TenantRecord | null> {
    const doc = await TenantModel.findByIdAndUpdate(
      id,
      {
        $set: {
          language: input.language,
          businessName: input.businessName,
          onboarded: true,
        },
      },
      { new: true, runValidators: true },
    ).lean();
    return doc ? toRecord(doc) : null;
  }
}

export class TenantService {
  constructor(private readonly repo: TenantRepository = new MongooseTenantRepository()) {}

  async findOrCreateByPhone(rawPhone: string): Promise<{ tenant: TenantRecord; isNew: boolean }> {
    const phone = normalizePhone(rawPhone);
    const existing = await this.repo.findByPhone(phone);
    if (existing) {
      return { tenant: existing, isNew: false };
    }

    const created = await this.repo.create({ phone });
    return { tenant: created, isNew: true };
  }

  async findById(tenantId: string): Promise<TenantRecord | null> {
    return this.repo.findById(tenantId);
  }

  async completeOnboarding(
    tenantId: string,
    input: { language: LanguageCode; businessName: string },
  ): Promise<TenantRecord> {
    if (!LANGUAGE_CODES.includes(input.language)) {
      throw new TenantError('INVALID_LANGUAGE', 'Unsupported language code', 400);
    }

    const businessName = input.businessName.trim();
    if (businessName.length === 0 || businessName.length > 120) {
      throw new TenantError(
        'INVALID_BUSINESS_NAME',
        'Business name must be between 1 and 120 characters',
        400,
      );
    }

    const updated = await this.repo.updateOnboarding(tenantId, {
      language: input.language,
      businessName,
    });

    if (!updated) {
      throw new TenantError('TENANT_NOT_FOUND', 'Business profile not found', 404);
    }

    return updated;
  }
}
