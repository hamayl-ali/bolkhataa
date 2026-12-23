import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  runWithTenantContext,
  TenantContextMissingError,
  type TenantContext,
} from '../../core/tenantContext.js';
import { TenantModel } from '../tenant/tenant.model.js';
import { CustomerModel } from './customer.model.js';
import { CustomerError, CustomerService } from './customer.service.js';

describe('CustomerService (unit)', () => {
  let mongod: MongoMemoryServer;
  let service: CustomerService;
  let tenantA: TenantContext;
  let tenantB: TenantContext;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await CustomerModel.syncIndexes();
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await CustomerModel.deleteMany({}).setOptions({ bypassTenant: true });
    await TenantModel.deleteMany({});

    const [docA, docB] = await Promise.all([
      TenantModel.create({
        phone: '03001111111',
        businessName: 'Al-Madina General Store',
        language: 'urd',
        onboarded: true,
      }),
      TenantModel.create({
        phone: '03002222222',
        businessName: 'Lahore Dairy Mart',
        language: 'pan',
        onboarded: true,
      }),
    ]);

    tenantA = {
      tenantId: docA._id.toString(),
      userId: docA._id.toString(),
      role: 'owner',
      phone: docA.phone,
    };

    tenantB = {
      tenantId: docB._id.toString(),
      userId: docB._id.toString(),
      role: 'owner',
      phone: docB.phone,
    };

    service = new CustomerService();
  });

  it('normalizes phone and enforces per-tenant phone uniqueness while allowing same phone across tenants', async () => {
    const createdA = await runWithTenantContext(tenantA, () =>
      service.createCustomer({
        name: 'Ahmed Ali',
        phone: '+92 321-1234567',
        notes: 'Regular milk buyer',
      }),
    );

    expect(createdA.phone).toBe('03211234567');
    expect(createdA.tenantId).toBe(tenantA.tenantId);
    expect(createdA.notes).toBe('Regular milk buyer');

    await expect(
      runWithTenantContext(tenantA, () =>
        service.createCustomer({
          name: 'Ahmed Duplicate',
          phone: '03211234567',
        }),
      ),
    ).rejects.toMatchObject({
      name: CustomerError.name,
      code: 'CUSTOMER_ALREADY_EXISTS',
      statusCode: 409,
    });

    const createdB = await runWithTenantContext(tenantB, () =>
      service.createCustomer({
        name: 'Ahmed Ali',
        phone: '03211234567',
      }),
    );

    expect(createdB.tenantId).toBe(tenantB.tenantId);
    expect(createdB.phone).toBe('03211234567');
  });

  it('resolves exact, ambiguous (two Ahmeds), and not_found customer names within tenant', async () => {
    await runWithTenantContext(tenantA, async () => {
      await service.createCustomer({ name: 'Ahmed Ali', phone: '03011111111' });
      await service.createCustomer({ name: 'Ahmed Khan', phone: '03012222222' });
      await service.createCustomer({ name: 'Bilal Raza', phone: '03013333333' });
    });

    await runWithTenantContext(tenantB, async () => {
      await service.createCustomer({ name: 'Bilal Other Tenant', phone: '03014444444' });
    });

    const ambiguous = await runWithTenantContext(tenantA, () => service.resolveByName('ahmed'));
    expect(ambiguous.status).toBe('ambiguous');
    if (ambiguous.status === 'ambiguous') {
      expect(ambiguous.candidates).toHaveLength(2);
      expect(ambiguous.candidates.map((c) => c.name)).toEqual(['Ahmed Ali', 'Ahmed Khan']);
    }

    const exact = await runWithTenantContext(tenantA, () => service.resolveByName('ahmed khan'));
    expect(exact.status).toBe('exact');
    if (exact.status === 'exact') {
      expect(exact.customer.name).toBe('Ahmed Khan');
    }

    const exactSingle = await runWithTenantContext(tenantA, () => service.resolveByName('bilal'));
    expect(exactSingle.status).toBe('exact');
    if (exactSingle.status === 'exact') {
      expect(exactSingle.customer.name).toBe('Bilal Raza');
    }

    const missing = await runWithTenantContext(tenantA, () => service.resolveByName('Usman'));
    expect(missing).toEqual({ status: 'not_found', candidates: [] });
  });

  it('lists and searches customers only within the active tenant', async () => {
    await runWithTenantContext(tenantA, async () => {
      await service.createCustomer({ name: 'Zainab Bibi', phone: '03111111111' });
      await service.createCustomer({ name: 'Kashif Mehmood', phone: '03122222222' });
    });
    await runWithTenantContext(tenantB, async () => {
      await service.createCustomer({ name: 'Zainab Shop B', phone: '03133333333' });
    });

    const listA = await runWithTenantContext(tenantA, () => service.listCustomers());
    expect(listA).toHaveLength(2);

    const searchByName = await runWithTenantContext(tenantA, () => service.listCustomers('zainab'));
    expect(searchByName).toHaveLength(1);
    expect(searchByName[0]?.name).toBe('Zainab Bibi');

    const searchByPhone = await runWithTenantContext(tenantA, () =>
      service.listCustomers('0312222'),
    );
    expect(searchByPhone).toHaveLength(1);
    expect(searchByPhone[0]?.name).toBe('Kashif Mehmood');
  });

  it('finds all business records for a customer phone via bypassTenant for portal queries', async () => {
    await runWithTenantContext(tenantA, () =>
      service.createCustomer({ name: 'Tariq Bhai', phone: '03331234567' }),
    );
    await runWithTenantContext(tenantB, () =>
      service.createCustomer({ name: 'Tariq Sahab', phone: '+923331234567' }),
    );

    const records = await service.findCustomerRecordsByPhone('0333-1234567');
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.businessName).sort()).toEqual([
      'Al-Madina General Store',
      'Lahore Dairy Mart',
    ]);
  });

  it('throws TenantContextMissingError when tenant-scoped query runs without context', async () => {
    await expect(service.listCustomers()).rejects.toBeInstanceOf(TenantContextMissingError);
  });
});
