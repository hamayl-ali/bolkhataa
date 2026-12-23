import { describe, expect, it } from 'vitest';
import type { LanguageCode } from '@bolkhata/shared';
import {
  getTenantContext,
  requireTenantId,
  runWithTenantContext,
  TenantContextMissingError,
} from '../../core/tenantContext.js';
import {
  normalizePhone,
  TenantError,
  TenantService,
  type TenantRecord,
  type TenantRepository,
} from './tenant.service.js';

class InMemoryTenantRepository implements TenantRepository {
  private readonly store = new Map<string, TenantRecord>();
  private seq = 0;

  async findByPhone(phone: string): Promise<TenantRecord | null> {
    for (const record of this.store.values()) {
      if (record.phone === phone) {
        return record;
      }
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
    if (!existing) {
      return null;
    }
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

describe('normalizePhone', () => {
  it('canonicalizes valid Pakistani mobile formats to 03XXXXXXXXX', () => {
    expect(normalizePhone('03001234567')).toBe('03001234567');
    expect(normalizePhone('0300-1234567')).toBe('03001234567');
    expect(normalizePhone('+92 300 1234567')).toBe('03001234567');
    expect(normalizePhone('923211234567')).toBe('03211234567');
  });

  it('rejects invalid phone numbers', () => {
    expect(() => normalizePhone('12345')).toThrow(TenantError);
    expect(() => normalizePhone('04212345678')).toThrow(TenantError);
    expect(() => normalizePhone('+14155551234')).toThrow(TenantError);
  });
});

describe('TenantContext AsyncLocalStorage', () => {
  it('throws TenantContextMissingError when called outside context', () => {
    expect(getTenantContext()).toBeUndefined();
    expect(() => requireTenantId()).toThrow(TenantContextMissingError);
  });

  it('isolates context per async execution chain', async () => {
    const [a, b] = await Promise.all([
      runWithTenantContext(
        { tenantId: 'tenant-A', userId: 'uA', role: 'owner', phone: '03001111111' },
        async () => {
          await new Promise((r) => setTimeout(r, 10));
          return requireTenantId();
        },
      ),
      runWithTenantContext(
        { tenantId: 'tenant-B', userId: 'uB', role: 'owner', phone: '03002222222' },
        async () => {
          await new Promise((r) => setTimeout(r, 5));
          return requireTenantId();
        },
      ),
    ]);

    expect(a).toBe('tenant-A');
    expect(b).toBe('tenant-B');
  });
});

describe('TenantService', () => {
  it('creates a new business on first login and returns existing on subsequent login', async () => {
    const service = new TenantService(new InMemoryTenantRepository());

    const first = await service.findOrCreateByPhone('+92 300 1234567');
    expect(first.isNew).toBe(true);
    expect(first.tenant.phone).toBe('03001234567');
    expect(first.tenant.onboarded).toBe(false);
    expect(first.tenant.language).toBe('urd');

    const second = await service.findOrCreateByPhone('0300-1234567');
    expect(second.isNew).toBe(false);
    expect(second.tenant.id).toBe(first.tenant.id);
  });

  it('completes onboarding with valid Pakistani language and spoken business name', async () => {
    const service = new TenantService(new InMemoryTenantRepository());
    const { tenant } = await service.findOrCreateByPhone('03011234567');

    const updated = await service.completeOnboarding(tenant.id, {
      language: 'skr',
      businessName: 'المدینہ کریانہ سٹور',
    });

    expect(updated.onboarded).toBe(true);
    expect(updated.language).toBe('skr');
    expect(updated.businessName).toBe('المدینہ کریانہ سٹور');
  });

  it('rejects empty businessName or missing tenant during onboarding', async () => {
    const service = new TenantService(new InMemoryTenantRepository());
    const { tenant } = await service.findOrCreateByPhone('03021234567');

    await expect(
      service.completeOnboarding(tenant.id, { language: 'urd', businessName: '   ' }),
    ).rejects.toThrow(TenantError);

    await expect(
      service.completeOnboarding('non-existent-id', { language: 'urd', businessName: 'Shop' }),
    ).rejects.toThrow(TenantError);
  });
});
