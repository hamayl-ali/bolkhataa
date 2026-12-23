import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import { signAccessToken } from '../auth/jwt.service.js';
import { TenantModel } from '../tenant/tenant.model.js';
import { InvoiceCounterModel } from './invoice-counter.model.js';
import { InvoiceModel } from './invoice.model.js';
import { createInvoiceRouter } from './invoice.routes.js';

describe('Invoices API (/api/invoices)', () => {
  let mongod: MongoMemoryServer;
  let app: express.Express;
  let tenantAId: string;
  let tenantBId: string;
  let ownerAToken: string;
  let ownerBToken: string;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await InvoiceModel.syncIndexes();
    await InvoiceCounterModel.syncIndexes();
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await InvoiceModel.deleteMany({}, { bypassTenant: true } as Record<string, unknown>);
    await InvoiceCounterModel.deleteMany({}, { bypassTenant: true } as Record<string, unknown>);
    await TenantModel.deleteMany({});
    await mongoose.connection.collection('customers').deleteMany({});

    const tenantA = await TenantModel.create({
      phone: '03001111111',
      businessName: 'Bismillah General Store',
      language: 'urd',
      onboarded: true,
    });
    const tenantB = await TenantModel.create({
      phone: '03002222222',
      businessName: 'Madina Karyana Mart',
      language: 'pan',
      onboarded: true,
    });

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
    app.use('/api/invoices', createInvoiceRouter());
  });

  it('assigns per-tenant unique sequential invoice numbers (Tenant A & B both start at INV-0001)', async () => {
    const custA = new mongoose.Types.ObjectId().toString();
    const custB = new mongoose.Types.ObjectId().toString();

    const a1 = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: custA,
        customerName: 'Ali Khan',
        customerPhone: '+92 321 1112222',
        items: [{ name: 'Chawal 10kg', quantity: 2, unitPrice: 1500 }],
      });

    expect(a1.status).toBe(201);
    expect(a1.body.invoice.invoiceNumber).toBe('INV-0001');
    expect(a1.body.invoice.subtotal).toBe(3000);
    expect(a1.body.invoice.total).toBe(3000);
    expect(a1.body.invoice.status).toBe('unpaid');
    expect(a1.body.invoice.customerPhone).toBe('03211112222');

    const a2 = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: custA,
        customerName: 'Ali Khan',
        customerPhone: '03211112222',
        items: [{ name: 'Atta 20kg', quantity: 1, unitPrice: 2200 }],
      });

    expect(a2.status).toBe(201);
    expect(a2.body.invoice.invoiceNumber).toBe('INV-0002');

    // Tenant B independently starts at INV-0001
    const b1 = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        customerId: custB,
        customerName: 'Bilal Ahmed',
        customerPhone: '03331112222',
        items: [{ name: 'Oil 5L', quantity: 1, unitPrice: 2800 }],
      });

    expect(b1.status).toBe(201);
    expect(b1.body.invoice.invoiceNumber).toBe('INV-0001');

    // Cross-tenant isolation on GET /:id
    const crossRead = await request(app)
      .get(`/api/invoices/${b1.body.invoice.id}`)
      .set('Authorization', `Bearer ${ownerAToken}`);
    expect(crossRead.status).toBe(404);
  });

  it('lists invoices via single $lookup aggregation pipeline without N+1 queries', async () => {
    const cust1Id = new mongoose.Types.ObjectId();
    const cust2Id = new mongoose.Types.ObjectId();

    await mongoose.connection.collection('customers').insertMany([
      {
        _id: cust1Id,
        tenantId: tenantAId,
        name: 'Usman Tariq (Updated)',
        phone: '03011112222',
      },
      {
        _id: cust2Id,
        tenantId: tenantAId,
        name: 'Zainab Bibi',
        phone: '03021112222',
      },
    ]);

    await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: cust1Id.toString(),
        customerName: 'Usman Tariq',
        customerPhone: '03011112222',
        items: [{ name: 'Sugar 5kg', quantity: 1, unitPrice: 750 }],
      });

    await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: cust2Id.toString(),
        customerName: 'Zainab Bibi',
        customerPhone: '03021112222',
        items: [{ name: 'Tea 1kg', quantity: 1, unitPrice: 1600 }],
      });

    // Also create a Tenant B invoice to verify tenant isolation
    await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        customerId: new mongoose.Types.ObjectId().toString(),
        customerName: 'Other Tenant Customer',
        customerPhone: '03099998888',
        items: [{ name: 'Soap', quantity: 3, unitPrice: 120 }],
      });

    const aggregateSpy = vi.spyOn(InvoiceModel, 'aggregate');
    const findSpy = vi.spyOn(InvoiceModel, 'find');

    const res = await request(app)
      .get('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(res.status).toBe(200);
    expect(res.body.invoices).toHaveLength(2);
    expect(aggregateSpy).toHaveBeenCalledTimes(1);
    expect(findSpy).not.toHaveBeenCalled();

    const usmanInvoice = res.body.invoices.find(
      (inv: { customerId: string }) => inv.customerId === cust1Id.toString(),
    );
    expect(usmanInvoice.customer.name).toBe('Usman Tariq (Updated)');
    expect(usmanInvoice.customer.phone).toBe('03011112222');

    // Filter by customerId & status
    const filtered = await request(app)
      .get(`/api/invoices?customerId=${cust2Id.toString()}&status=unpaid`)
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(filtered.status).toBe(200);
    expect(filtered.body.invoices).toHaveLength(1);
    expect(filtered.body.invoices[0].customer.name).toBe('Zainab Bibi');

    aggregateSpy.mockRestore();
    findSpy.mockRestore();
  });

  it('applies discounts, clamps total at 0, and updates status when fully covered', async () => {
    const custId = new mongoose.Types.ObjectId().toString();
    const created = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: custId,
        customerName: 'Farhan Ali',
        customerPhone: '03451234567',
        items: [{ name: 'Flour 20kg', quantity: 1, unitPrice: 1000 }],
      });

    const invoiceId = created.body.invoice.id;

    // Apply partial discount of 250 -> total becomes 750, stays unpaid
    const d1 = await request(app)
      .post(`/api/invoices/${invoiceId}/discount`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ amount: 250 });

    expect(d1.status).toBe(200);
    expect(d1.body.invoice.discount).toBe(250);
    expect(d1.body.invoice.total).toBe(750);
    expect(d1.body.invoice.status).toBe('unpaid');

    // Apply excessive discount of 5000 -> total clamped to 0, never negative, status becomes paid
    const d2 = await request(app)
      .post(`/api/invoices/${invoiceId}/discount`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ amount: 5000 });

    expect(d2.status).toBe(200);
    expect(d2.body.invoice.discount).toBe(1000);
    expect(d2.body.invoice.total).toBe(0);
    expect(d2.body.invoice.status).toBe('paid');
  });

  it('returns cross-shop customer portal invoices filtered strictly by verified JWT phone', async () => {
    const sharedPhone = '03115556666';

    await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: new mongoose.Types.ObjectId().toString(),
        customerName: 'Hamza Raza',
        customerPhone: sharedPhone,
        items: [{ name: 'Milk Pack', quantity: 4, unitPrice: 280 }],
      });

    await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        customerId: new mongoose.Types.ObjectId().toString(),
        customerName: 'Hamza Raza',
        customerPhone: '+92-311-5556666',
        items: [{ name: 'Cooking Oil', quantity: 1, unitPrice: 1900 }],
      });

    // Unrelated customer invoice
    await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: new mongoose.Types.ObjectId().toString(),
        customerName: 'Someone Else',
        customerPhone: '03119999999',
        items: [{ name: 'Salt', quantity: 1, unitPrice: 100 }],
      });

    const customerToken = signAccessToken({
      userId: `customer:${sharedPhone}`,
      tenantId: 'customer-portal',
      role: 'customer',
      phone: sharedPhone,
    });

    const portalRes = await request(app)
      .get('/api/invoices/portal/my')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(portalRes.status).toBe(200);
    expect(portalRes.body.invoices).toHaveLength(2);
    const businesses = portalRes.body.invoices
      .map((inv: { businessName: string }) => inv.businessName)
      .sort();
    expect(businesses).toEqual(['Bismillah General Store', 'Madina Karyana Mart']);

    // Owner cannot access customer portal endpoint
    const ownerPortalAttempt = await request(app)
      .get('/api/invoices/portal/my')
      .set('Authorization', `Bearer ${ownerAToken}`);
    expect(ownerPortalAttempt.status).toBe(403);
  });
});
