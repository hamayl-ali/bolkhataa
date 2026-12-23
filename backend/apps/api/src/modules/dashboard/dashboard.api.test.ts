import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import {
  CacheService,
  InMemoryCacheClient,
  type CacheClient,
} from '../../core/redis.js';
import { signAccessToken } from '../auth/jwt.service.js';
import { createDashboardRouter } from './dashboard.routes.js';
import { DashboardService } from './dashboard.service.js';

function createOwnerToken(tenantId: string): string {
  return signAccessToken({
    userId: `owner-${tenantId}`,
    tenantId,
    role: 'owner',
    phone: '03001234567',
  });
}

function createCustomerToken(tenantId: string): string {
  return signAccessToken({
    userId: `customer-${tenantId}`,
    tenantId,
    role: 'customer',
    phone: '03119876543',
  });
}

describe('Dashboard API (/api/dashboard)', () => {
  let mongod: MongoMemoryServer;
  let app: express.Express;
  let memCache: InMemoryCacheClient;
  let dashboardService: DashboardService;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    const db = mongoose.connection.db!;
    await Promise.all([
      db.collection('invoices').deleteMany({}),
      db.collection('payments').deleteMany({}),
      db.collection('stockitems').deleteMany({}),
    ]);

    memCache = new InMemoryCacheClient();
    dashboardService = new DashboardService({
      cacheService: new CacheService({ client: memCache }),
      summaryTtlSeconds: 60,
    });

    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/dashboard', createDashboardRouter({ dashboardService }));
  });

  async function seedTenantData() {
    const db = mongoose.connection.db!;
    const now = new Date();
    const tenDaysAgo = new Date(now);
    tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);

    await db.collection('invoices').insertMany([
      {
        tenantId: 'tenant-A',
        invoiceNumber: 'INV-001',
        customerName: 'Ahmed Traders',
        totalAmount: 10000,
        paidAmount: 4000,
        status: 'partial',
        createdAt: now,
      },
      {
        tenantId: 'tenant-A',
        invoiceNumber: 'INV-002',
        customerName: 'Bilal Store',
        totalAmount: 5000,
        paidAmount: 0,
        status: 'unpaid',
        createdAt: now,
      },
      {
        tenantId: 'tenant-A',
        invoiceNumber: 'INV-003',
        customerName: 'Ahmed Traders',
        totalAmount: 8000,
        paidAmount: 8000,
        status: 'paid',
        createdAt: tenDaysAgo,
      },
      // Different tenant — must never leak into tenant-A
      {
        tenantId: 'tenant-B',
        invoiceNumber: 'INV-999',
        customerName: 'Other Tenant Customer',
        totalAmount: 99999,
        paidAmount: 0,
        status: 'unpaid',
        createdAt: now,
      },
    ]);

    await db.collection('payments').insertMany([
      {
        tenantId: 'tenant-A',
        customerName: 'Ahmed Traders',
        amount: 4000,
        createdAt: now,
      },
      {
        tenantId: 'tenant-B',
        customerName: 'Other Tenant Customer',
        amount: 50000,
        createdAt: now,
      },
    ]);

    await db.collection('stockitems').insertMany([
      {
        tenantId: 'tenant-A',
        itemName: 'Sugar',
        normalizedName: 'sugar',
        quantity: 2,
        unitPrice: 150,
        unit: 'kg',
        lowStockThreshold: 5,
      },
      {
        tenantId: 'tenant-A',
        itemName: 'Flour',
        normalizedName: 'flour',
        quantity: 20,
        unitPrice: 140,
        unit: 'kg',
        lowStockThreshold: 5,
      },
      {
        tenantId: 'tenant-B',
        itemName: 'Oil',
        normalizedName: 'oil',
        quantity: 1,
        unitPrice: 500,
        unit: 'ltr',
        lowStockThreshold: 5,
      },
    ]);
  }

  it('enforces owner-only access on dashboard endpoints', async () => {
    const noAuth = await request(app).get('/api/dashboard/summary');
    expect(noAuth.status).toBe(401);

    const customerRes = await request(app)
      .get('/api/dashboard/summary')
      .set('Authorization', `Bearer ${createCustomerToken('tenant-A')}`);
    expect(customerRes.status).toBe(403);
  });

  it('serves cache miss -> cache hit -> recompute after invalidation', async () => {
    await seedTenantData();
    const token = createOwnerToken('tenant-A');

    // First call: cache miss
    const first = await request(app)
      .get('/api/dashboard/summary')
      .set('Authorization', `Bearer ${token}`);

    expect(first.status).toBe(200);
    expect(first.body.cache).toBe('miss');
    expect(typeof first.body.latencyMs).toBe('number');
    expect(first.body.data).toMatchObject({
      todaySales: 15000,
      pendingDues: 11000,
      unpaidInvoiceCount: 2,
      lowStockCount: 1,
    });
    expect(first.body.data.bestCustomerThisMonth?.customerName).toBe('Ahmed Traders');

    // Mutate DB directly without invalidating cache
    await mongoose.connection.db!.collection('invoices').insertOne({
      tenantId: 'tenant-A',
      invoiceNumber: 'INV-004',
      customerName: 'Cash Customer',
      totalAmount: 3000,
      paidAmount: 3000,
      status: 'paid',
      createdAt: new Date(),
    });

    // Second call: cache hit returns cached value
    const second = await request(app)
      .get('/api/dashboard/summary')
      .set('Authorization', `Bearer ${token}`);

    expect(second.status).toBe(200);
    expect(second.body.cache).toBe('hit');
    expect(second.body.data.todaySales).toBe(15000);

    // Invalidate cache and verify fresh computation
    await dashboardService.invalidateSummary('tenant-A');

    const third = await request(app)
      .get('/api/dashboard/summary')
      .set('Authorization', `Bearer ${token}`);

    expect(third.status).toBe(200);
    expect(third.body.cache).toBe('miss');
    expect(third.body.data.todaySales).toBe(18000);
  });

  it('automatically falls back to MongoDB when Redis throws an error', async () => {
    await seedTenantData();
    const token = createOwnerToken('tenant-A');

    const failingRedis: CacheClient = {
      get: vi.fn().mockRejectedValue(new Error('Redis connection reset')),
      set: vi.fn().mockRejectedValue(new Error('Redis connection reset')),
      del: vi.fn().mockRejectedValue(new Error('Redis connection reset')),
    };

    const fallbackApp = express();
    fallbackApp.use(express.json());
    fallbackApp.use(requestIdMiddleware);
    fallbackApp.use(
      '/api/dashboard',
      createDashboardRouter({
        dashboardService: new DashboardService({
          cacheService: new CacheService({ client: failingRedis }),
        }),
      }),
    );

    const res = await request(fallbackApp)
      .get('/api/dashboard/summary')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.cache).toBe('fallback');
    expect(res.body.data).toMatchObject({
      todaySales: 15000,
      pendingDues: 11000,
      unpaidInvoiceCount: 2,
      lowStockCount: 1,
    });
  });

  it('returns sales by period, pending dues filtered by customer, and best customer', async () => {
    await seedTenantData();
    const token = createOwnerToken('tenant-A');

    const salesToday = await request(app)
      .get('/api/dashboard/sales?period=today')
      .set('Authorization', `Bearer ${token}`);
    expect(salesToday.status).toBe(200);
    expect(salesToday.body).toMatchObject({
      period: 'today',
      totalSales: 15000,
      totalCollected: 4000,
      invoiceCount: 2,
      paymentCount: 1,
    });

    const invalidPeriod = await request(app)
      .get('/api/dashboard/sales?period=decade')
      .set('Authorization', `Bearer ${token}`);
    expect(invalidPeriod.status).toBe(400);

    const duesFiltered = await request(app)
      .get('/api/dashboard/dues?customerName=Ahmed')
      .set('Authorization', `Bearer ${token}`);
    expect(duesFiltered.status).toBe(200);
    expect(duesFiltered.body.totalPendingDues).toBe(6000);
    expect(duesFiltered.body.unpaidInvoiceCount).toBe(1);
    expect(duesFiltered.body.customers[0].customerName).toBe('Ahmed Traders');

    const bestCustomer = await request(app)
      .get('/api/dashboard/best-customer?period=all')
      .set('Authorization', `Bearer ${token}`);
    expect(bestCustomer.status).toBe(200);
    expect(bestCustomer.body.customer).toMatchObject({
      customerName: 'Ahmed Traders',
      totalSpent: 18000,
      invoiceCount: 2,
    });
  });
});
