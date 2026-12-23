import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import { signAccessToken } from '../auth/jwt.service.js';
import { InvoiceCounterModel } from '../invoices/invoice-counter.model.js';
import { InvoiceModel } from '../invoices/invoice.model.js';
import { createInvoiceRouter } from '../invoices/invoice.routes.js';
import { TenantModel } from '../tenant/tenant.model.js';
import { PaymentModel } from './payment.model.js';
import { createPaymentRouter } from './payment.routes.js';

describe('Payments API (/api/payments)', () => {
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
    await PaymentModel.syncIndexes();
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await PaymentModel.deleteMany({}, { bypassTenant: true } as Record<string, unknown>);
    await InvoiceModel.deleteMany({}, { bypassTenant: true } as Record<string, unknown>);
    await InvoiceCounterModel.deleteMany({}, { bypassTenant: true } as Record<string, unknown>);
    await TenantModel.deleteMany({});

    const tenantA = await TenantModel.create({
      phone: '03001111111',
      businessName: 'Al-Noor Kiryana',
      language: 'urd',
      onboarded: true,
    });
    const tenantB = await TenantModel.create({
      phone: '03002222222',
      businessName: 'Rehman Traders',
      language: 'urd',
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
    app.use('/api/payments', createPaymentRouter());
  });

  it('transitions invoice unpaid -> partly_paid -> paid across sequential payments', async () => {
    const customerId = new mongoose.Types.ObjectId().toString();

    const invRes = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId,
        customerName: 'Salman Malik',
        customerPhone: '03221234567',
        items: [{ name: 'Basmati Rice 10kg', quantity: 1, unitPrice: 3000 }],
      });

    const invoiceId = invRes.body.invoice.id;
    expect(invRes.body.invoice.status).toBe('unpaid');

    // Partial payment via JazzCash
    const p1 = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        invoiceId,
        amount: 1200,
        method: 'jazzcash',
      });

    expect(p1.status).toBe(201);
    expect(p1.body.payment.amount).toBe(1200);
    expect(p1.body.payment.method).toBe('jazzcash');
    expect(p1.body.payment.invoiceNumber).toBe('INV-0001');
    expect(p1.body.invoice.paidAmount).toBe(1200);
    expect(p1.body.invoice.balanceDue).toBe(1800);
    expect(p1.body.invoice.status).toBe('partly_paid');

    // Final payment via cash
    const p2 = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        invoiceId,
        amount: 1800,
        method: 'cash',
      });

    expect(p2.status).toBe(201);
    expect(p2.body.invoice.paidAmount).toBe(3000);
    expect(p2.body.invoice.balanceDue).toBe(0);
    expect(p2.body.invoice.status).toBe('paid');

    // Additional payment on already-paid invoice is rejected
    const p3 = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        invoiceId,
        amount: 100,
      });

    expect(p3.status).toBe(409);
    expect(p3.body.code).toBe('INVOICE_ALREADY_PAID');

    // Owner listPayments returns both tenant payments
    const list = await request(app)
      .get('/api/payments')
      .set('Authorization', `Bearer ${ownerAToken}`);
    expect(list.status).toBe(200);
    expect(list.body.payments).toHaveLength(2);

    // Tenant B sees zero payments
    const listB = await request(app)
      .get('/api/payments')
      .set('Authorization', `Bearer ${ownerBToken}`);
    expect(listB.status).toBe(200);
    expect(listB.body.payments).toHaveLength(0);
  });

  it('records payment against latest open invoice when only customerId is supplied', async () => {
    const customerId = new mongoose.Types.ObjectId().toString();

    await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId,
        customerName: 'Kamran Shah',
        customerPhone: '03311234567',
        items: [{ name: 'Older Item', quantity: 1, unitPrice: 500 }],
        issuedAt: new Date('2026-01-01T10:00:00Z'),
      });

    const latestInv = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId,
        customerName: 'Kamran Shah',
        customerPhone: '03311234567',
        items: [{ name: 'Newer Item', quantity: 1, unitPrice: 1000 }],
        issuedAt: new Date('2026-01-05T10:00:00Z'),
      });

    const payRes = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId,
        amount: 400,
        method: 'easypaisa',
      });

    expect(payRes.status).toBe(201);
    expect(payRes.body.payment.invoiceId).toBe(latestInv.body.invoice.id);
    expect(payRes.body.invoice.status).toBe('partly_paid');
    expect(payRes.body.invoice.paidAmount).toBe(400);
  });

  it('transitions partly_paid invoice to paid when subsequent discount covers remaining balance', async () => {
    const customerId = new mongoose.Types.ObjectId().toString();
    const invRes = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId,
        customerName: 'Tariq Mahmood',
        customerPhone: '03051234567',
        items: [{ name: 'Ghee Tin', quantity: 1, unitPrice: 2000 }],
      });

    const invoiceId = invRes.body.invoice.id;

    await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ invoiceId, amount: 1800, method: 'bank' });

    const discountRes = await request(app)
      .post(`/api/invoices/${invoiceId}/discount`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ amount: 200 });

    expect(discountRes.status).toBe(200);
    expect(discountRes.body.invoice.total).toBe(1800);
    expect(discountRes.body.invoice.paidAmount).toBe(1800);
    expect(discountRes.body.invoice.status).toBe('paid');
  });

  it('returns cross-shop customer portal payments filtered strictly by verified JWT phone', async () => {
    const customerPhone = '03157778888';

    const invA = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId: new mongoose.Types.ObjectId().toString(),
        customerName: 'Nadia Bibi',
        customerPhone,
        items: [{ name: 'Dal Chana', quantity: 2, unitPrice: 400 }],
      });

    const invB = await request(app)
      .post('/api/invoices')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        customerId: new mongoose.Types.ObjectId().toString(),
        customerName: 'Nadia Bibi',
        customerPhone,
        items: [{ name: 'Spices Pack', quantity: 1, unitPrice: 600 }],
      });

    await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ invoiceId: invA.body.invoice.id, amount: 500, method: 'cash' });

    await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({ invoiceId: invB.body.invoice.id, amount: 600, method: 'jazzcash' });

    const customerToken = signAccessToken({
      userId: `customer:${customerPhone}`,
      tenantId: 'customer-portal',
      role: 'customer',
      phone: customerPhone,
    });

    const portalRes = await request(app)
      .get('/api/payments/portal/my')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(portalRes.status).toBe(200);
    expect(portalRes.body.payments).toHaveLength(2);
    const businesses = portalRes.body.payments
      .map((p: { businessName: string }) => p.businessName)
      .sort();
    expect(businesses).toEqual(['Al-Noor Kiryana', 'Rehman Traders']);
  });
});
