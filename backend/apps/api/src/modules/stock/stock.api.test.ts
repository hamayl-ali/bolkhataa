import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import { CacheService, dashboardSummaryKey, InMemoryCacheClient } from '../../core/redis.js';
import { signAccessToken } from '../auth/jwt.service.js';
import { StockItemModel } from './stock.model.js';
import { createStockRouter } from './stock.routes.js';
import { StockService } from './stock.service.js';

function createOwnerToken(tenantId: string, phone = '03001234567'): string {
  return signAccessToken({
    userId: `owner-${tenantId}`,
    tenantId,
    role: 'owner',
    phone,
  });
}

function createCustomerToken(tenantId: string, phone = '03119876543'): string {
  return signAccessToken({
    userId: `customer-${tenantId}`,
    tenantId,
    role: 'customer',
    phone,
  });
}

describe('Stock API (/api/stock)', () => {
  let mongod: MongoMemoryServer;
  let app: express.Express;
  let memCache: InMemoryCacheClient;
  let cacheService: CacheService;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await StockItemModel.deleteMany({}, { bypassTenant: true });

    memCache = new InMemoryCacheClient();
    cacheService = new CacheService({ client: memCache });

    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/stock', createStockRouter({ stockService: new StockService(cacheService) }));
  });

  it('rejects unauthenticated and non-owner requests', async () => {
    const noAuth = await request(app).get('/api/stock');
    expect(noAuth.status).toBe(401);

    const customerRes = await request(app)
      .get('/api/stock')
      .set('Authorization', `Bearer ${createCustomerToken('tenant-1')}`);
    expect(customerRes.status).toBe(403);
  });

  it('upserts stock atomically, normalizes names, and invalidates dashboard cache', async () => {
    const token = createOwnerToken('tenant-1');
    await cacheService.setJson(dashboardSummaryKey('tenant-1'), { cached: true }, 60);

    const createRes = await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${token}`)
      .send({
        itemName: '  Basmati   Rice ',
        quantityDelta: 20,
        unitPrice: 320,
        unit: 'kg',
        lowStockThreshold: 5,
      });

    expect(createRes.status).toBe(200);
    expect(createRes.body.item).toMatchObject({
      tenantId: 'tenant-1',
      itemName: 'Basmati   Rice',
      normalizedName: 'basmati rice',
      quantity: 20,
      unitPrice: 320,
      unit: 'kg',
      lowStockThreshold: 5,
      isLowStock: false,
    });

    // Dashboard summary cache should have been invalidated
    expect(await cacheService.getJson(dashboardSummaryKey('tenant-1'))).toBeNull();

    // Updating with different casing merges into the same normalized stock item
    const incRes = await request(app)
      .post('/api/stock/upsert')
      .set('Authorization', `Bearer ${token}`)
      .send({
        itemName: 'basmati rice',
        quantityDelta: 5,
      });

    expect(incRes.status).toBe(200);
    expect(incRes.body.item.quantity).toBe(25);
    expect(incRes.body.item.unitPrice).toBe(320);

    // Decrementing within bounds succeeds
    const decRes = await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${token}`)
      .send({
        itemName: 'BASMATI RICE',
        quantityDelta: -21,
      });

    expect(decRes.status).toBe(200);
    expect(decRes.body.item.quantity).toBe(4);
    expect(decRes.body.item.isLowStock).toBe(true);
  });

  it('rejects negative resulting stock quantity without mutating existing balance', async () => {
    const token = createOwnerToken('tenant-1');

    await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${token}`)
      .send({ itemName: 'Sugar', quantityDelta: 3, unitPrice: 150, unit: 'kg' });

    const overdraw = await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${token}`)
      .send({ itemName: 'Sugar', quantityDelta: -5 });

    expect(overdraw.status).toBe(400);
    expect(overdraw.body.code).toBe('INSUFFICIENT_STOCK');

    // Non-existent item negative delta also rejected
    const missingOverdraw = await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${token}`)
      .send({ itemName: 'Cooking Oil', quantityDelta: -1 });

    expect(missingOverdraw.status).toBe(400);
    expect(missingOverdraw.body.code).toBe('INSUFFICIENT_STOCK');

    // Verify Sugar quantity remained untouched
    const statusRes = await request(app)
      .get('/api/stock/status?itemName=Sugar')
      .set('Authorization', `Bearer ${token}`);

    expect(statusRes.status).toBe(200);
    expect(statusRes.body.item.quantity).toBe(3);
  });

  it('filters by search and lowStockOnly and enforces strict tenant isolation', async () => {
    const tokenA = createOwnerToken('tenant-A');
    const tokenB = createOwnerToken('tenant-B');

    await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ itemName: 'Tea Pack', quantityDelta: 2, unitPrice: 450, lowStockThreshold: 5 });

    await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ itemName: 'Wheat Flour', quantityDelta: 40, unitPrice: 140, lowStockThreshold: 10 });

    await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ itemName: 'Tea Pack', quantityDelta: 100, unitPrice: 500 });

    const lowOnly = await request(app)
      .get('/api/stock?lowStockOnly=true')
      .set('Authorization', `Bearer ${tokenA}`);

    expect(lowOnly.status).toBe(200);
    expect(lowOnly.body.count).toBe(1);
    expect(lowOnly.body.items[0].normalizedName).toBe('tea pack');
    expect(lowOnly.body.items[0].quantity).toBe(2);

    const searchRes = await request(app)
      .get('/api/stock?search=flour')
      .set('Authorization', `Bearer ${tokenA}`);

    expect(searchRes.status).toBe(200);
    expect(searchRes.body.count).toBe(1);
    expect(searchRes.body.items[0].normalizedName).toBe('wheat flour');

    const statusAll = await request(app)
      .get('/api/stock/status')
      .set('Authorization', `Bearer ${tokenA}`);

    expect(statusAll.status).toBe(200);
    expect(statusAll.body.totalItems).toBe(2);
    expect(statusAll.body.lowStockCount).toBe(1);
    expect(statusAll.body.totalInventoryValue).toBe(2 * 450 + 40 * 140);

    // Tenant B sees only its own Tea Pack with quantity 100
    const tenantBList = await request(app)
      .get('/api/stock')
      .set('Authorization', `Bearer ${tokenB}`);

    expect(tenantBList.status).toBe(200);
    expect(tenantBList.body.count).toBe(1);
    expect(tenantBList.body.items[0].quantity).toBe(100);
  });
});
