import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import { signAccessToken } from '../auth/jwt.service.js';
import { TenantModel } from '../tenant/tenant.model.js';
import { CustomerModel } from './customer.model.js';
import { createCustomerRouter } from './customer.routes.js';

describe('Customers API (/api/customers)', () => {
  let mongod: MongoMemoryServer;
  let app: express.Express;
  let ownerAToken: string;
  let ownerBToken: string;
  let tenantAId: string;
  let tenantBId: string;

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

    const [tenantA, tenantB] = await Promise.all([
      TenantModel.create({
        phone: '03001000001',
        businessName: 'Bismillah Kiryana',
        language: 'urd',
        onboarded: true,
      }),
      TenantModel.create({
        phone: '03001000002',
        businessName: 'Karachi Bakery',
        language: 'urd',
        onboarded: true,
      }),
    ]);

    tenantAId = tenantA._id.toString();
    tenantBId = tenantB._id.toString();

    ownerAToken = signAccessToken({
      userId: tenantAId,
      tenantId: tenantAId,
      role: 'owner',
      phone: tenantA.phone,
    });

    ownerBToken = signAccessToken({
      userId: tenantBId,
      tenantId: tenantBId,
      role: 'owner',
      phone: tenantB.phone,
    });

    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/customers', createCustomerRouter());
  });

  it('supports owner CRUD, search, and enforces per-tenant phone uniqueness', async () => {
    const createRes = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Imran Malik', phone: '+92 321 5556667', notes: 'Monthly account' });

    expect(createRes.status).toBe(201);
    expect(createRes.body.customer.phone).toBe('03215556667');
    expect(createRes.body.customer.tenantId).toBe(tenantAId);

    // Duplicate phone in same tenant fails with 409
    const dupRes = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Imran Copy', phone: '03215556667' });

    expect(dupRes.status).toBe(409);
    expect(dupRes.body.code).toBe('CUSTOMER_ALREADY_EXISTS');

    // Same phone in another tenant succeeds
    const otherTenantRes = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({ name: 'Imran Malik', phone: '03215556667' });

    expect(otherTenantRes.status).toBe(201);
    expect(otherTenantRes.body.customer.tenantId).toBe(tenantBId);

    // Get by ID
    const getRes = await request(app)
      .get(`/api/customers/${createRes.body.customer.id}`)
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(getRes.status).toBe(200);
    expect(getRes.body.customer.name).toBe('Imran Malik');

    // List with search
    const listRes = await request(app)
      .get('/api/customers?search=imran')
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(listRes.status).toBe(200);
    expect(listRes.body.customers).toHaveLength(1);
    expect(listRes.body.customers[0].id).toBe(createRes.body.customer.id);
  });

  it('returns ambiguous disambiguation when two Ahmeds exist in the same tenant', async () => {
    await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Ahmed Ali', phone: '03011111111' });

    await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Ahmed Raza', phone: '03012222222' });

    const ambiguousRes = await request(app)
      .get('/api/customers/resolve?name=Ahmed')
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(ambiguousRes.status).toBe(200);
    expect(ambiguousRes.body.status).toBe('ambiguous');
    expect(ambiguousRes.body.candidates).toHaveLength(2);

    const exactRes = await request(app)
      .get('/api/customers/resolve?name=ahmed%20raza')
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(exactRes.status).toBe(200);
    expect(exactRes.body.status).toBe('exact');
    expect(exactRes.body.customer.name).toBe('Ahmed Raza');

    const notFoundRes = await request(app)
      .get('/api/customers/resolve?name=Nobody')
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(notFoundRes.status).toBe(200);
    expect(notFoundRes.body.status).toBe('not_found');
    expect(notFoundRes.body.candidates).toEqual([]);
  });

  it('isolates tenants strictly even when a forged x-tenant-id header is sent', async () => {
    const created = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Secret Customer', phone: '03451112223' });

    const crossGet = await request(app)
      .get(`/api/customers/${created.body.customer.id}`)
      .set('Authorization', `Bearer ${ownerBToken}`)
      .set('x-tenant-id', tenantAId);

    expect(crossGet.status).toBe(404);
    expect(crossGet.body.code).toBe('CUSTOMER_NOT_FOUND');

    const crossList = await request(app)
      .get('/api/customers')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .set('x-tenant-id', tenantAId);

    expect(crossList.status).toBe(200);
    expect(crossList.body.customers).toEqual([]);
  });

  it('allows authenticated customer role to view their businesses via /portal/me and blocks cross-role access', async () => {
    await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Salman', phone: '03339998887' });

    await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({ name: 'Salman Bhai', phone: '03339998887' });

    const customerToken = signAccessToken({
      userId: 'customer:03339998887',
      tenantId: 'customer:03339998887',
      role: 'customer',
      phone: '03339998887',
    });

    const portalRes = await request(app)
      .get('/api/customers/portal/me')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(portalRes.status).toBe(200);
    expect(portalRes.body.businesses).toHaveLength(2);
    expect(
      portalRes.body.businesses.map((b: { businessName: string }) => b.businessName).sort(),
    ).toEqual(['Bismillah Kiryana', 'Karachi Bakery']);

    // Customer cannot call owner endpoints
    const forbiddenOwnerRoute = await request(app)
      .get('/api/customers')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(forbiddenOwnerRoute.status).toBe(403);
    expect(forbiddenOwnerRoute.body.code).toBe('FORBIDDEN');

    // Owner cannot call customer portal endpoint
    const forbiddenPortalRoute = await request(app)
      .get('/api/customers/portal/me')
      .set('Authorization', `Bearer ${ownerAToken}`);
    expect(forbiddenPortalRoute.status).toBe(403);
    expect(forbiddenPortalRoute.body.code).toBe('FORBIDDEN');
  });
});
