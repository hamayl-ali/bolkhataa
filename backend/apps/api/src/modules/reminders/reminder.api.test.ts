import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import { signAccessToken } from '../auth/jwt.service.js';
import { CustomerModel } from '../customers/customer.model.js';
import { createCustomerRouter } from '../customers/customer.routes.js';
import { TenantModel } from '../tenant/tenant.model.js';
import { ReminderModel } from './reminder.model.js';
import { createReminderRouter } from './reminder.routes.js';
import type { ReminderRecord } from './reminder.service.js';

describe('Reminders API (/api/reminders)', () => {
  let mongod: MongoMemoryServer;
  let app: express.Express;
  let ownerAToken: string;
  let ownerBToken: string;
  let tenantAId: string;
  let tenantBId: string;
  let onReminderSent: ReturnType<typeof vi.fn<(reminder: ReminderRecord) => void>>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await Promise.all([CustomerModel.syncIndexes(), ReminderModel.syncIndexes()]);
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await ReminderModel.deleteMany({}).setOptions({ bypassTenant: true });
    await CustomerModel.deleteMany({}).setOptions({ bypassTenant: true });
    await TenantModel.deleteMany({});

    const [tenantA, tenantB] = await Promise.all([
      TenantModel.create({
        phone: '03005000001',
        businessName: 'Madina Electronics',
        language: 'urd',
        onboarded: true,
      }),
      TenantModel.create({
        phone: '03005000002',
        businessName: 'Sialkot Sports',
        language: 'pan',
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

    onReminderSent = vi.fn<(reminder: ReminderRecord) => void>();

    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use('/api/customers', createCustomerRouter());
    app.use('/api/reminders', createReminderRouter({ onReminderSent }));
  });

  it('sends in-app reminders, triggers onReminderSent callback, and lists tenant reminders', async () => {
    const custRes = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Usman Tariq', phone: '03217778889' });

    const customerId = custRes.body.customer.id as string;

    const sendRes = await request(app)
      .post('/api/reminders')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        customerId,
        message: 'Assalam-o-Alaikum, please clear Rs. 2,500 balance.',
        amount: 2500,
      });

    expect(sendRes.status).toBe(201);
    expect(sendRes.body.reminder.customerId).toBe(customerId);
    expect(sendRes.body.reminder.customerName).toBe('Usman Tariq');
    expect(sendRes.body.reminder.customerPhone).toBe('03217778889');
    expect(sendRes.body.reminder.amount).toBe(2500);
    expect(sendRes.body.reminder.status).toBe('sent');

    expect(onReminderSent).toHaveBeenCalledTimes(1);
    expect(onReminderSent).toHaveBeenCalledWith(
      expect.objectContaining({
        id: sendRes.body.reminder.id,
        tenantId: tenantAId,
        customerPhone: '03217778889',
        amount: 2500,
      }),
    );

    const listRes = await request(app)
      .get('/api/reminders')
      .set('Authorization', `Bearer ${ownerAToken}`);

    expect(listRes.status).toBe(200);
    expect(listRes.body.reminders).toHaveLength(1);
    expect(listRes.body.reminders[0].id).toBe(sendRes.body.reminder.id);
  });

  it('enforces tenant isolation on sending and listing reminders', async () => {
    const custARes = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Hassan', phone: '03009990001' });

    const customerAId = custARes.body.customer.id as string;

    // Owner B cannot send a reminder to Owner A's customer
    const crossSend = await request(app)
      .post('/api/reminders')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({
        customerId: customerAId,
        message: 'Unauthorized reminder',
      });

    expect(crossSend.status).toBe(404);
    expect(crossSend.body.code).toBe('CUSTOMER_NOT_FOUND');

    // Owner A sends a reminder
    await request(app)
      .post('/api/reminders')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ customerId: customerAId, message: 'Friendly reminder', amount: 1000 });

    // Owner B sees zero reminders
    const ownerBList = await request(app)
      .get('/api/reminders')
      .set('Authorization', `Bearer ${ownerBToken}`);

    expect(ownerBList.status).toBe(200);
    expect(ownerBList.body.reminders).toEqual([]);
  });

  it('allows customer role to read their reminders via /my and mark own reminder as read', async () => {
    const custARes = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ name: 'Farhan', phone: '03112223334' });

    const custBRes = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({ name: 'Farhan Bhai', phone: '03112223334' });

    const rem1 = await request(app)
      .post('/api/reminders')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ customerId: custARes.body.customer.id, message: 'Shop A due Rs 500', amount: 500 });

    await request(app)
      .post('/api/reminders')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .send({ customerId: custBRes.body.customer.id, message: 'Shop B due Rs 800', amount: 800 });

    const farhanToken = signAccessToken({
      userId: 'customer:03112223334',
      tenantId: 'customer:03112223334',
      role: 'customer',
      phone: '03112223334',
    });

    const otherCustomerToken = signAccessToken({
      userId: 'customer:03119999999',
      tenantId: 'customer:03119999999',
      role: 'customer',
      phone: '03119999999',
    });

    const myRes = await request(app)
      .get('/api/reminders/my')
      .set('Authorization', `Bearer ${farhanToken}`);

    expect(myRes.status).toBe(200);
    expect(myRes.body.reminders).toHaveLength(2);

    // Other customer cannot mark Farhan's reminder as read
    const otherMarkRead = await request(app)
      .patch(`/api/reminders/${rem1.body.reminder.id}/read`)
      .set('Authorization', `Bearer ${otherCustomerToken}`);

    expect(otherMarkRead.status).toBe(404);
    expect(otherMarkRead.body.code).toBe('REMINDER_NOT_FOUND');

    // Farhan marks own reminder as read
    const markRead = await request(app)
      .patch(`/api/reminders/${rem1.body.reminder.id}/read`)
      .set('Authorization', `Bearer ${farhanToken}`);

    expect(markRead.status).toBe(200);
    expect(markRead.body.reminder.status).toBe('read');

    // Role boundaries
    const customerSend = await request(app)
      .post('/api/reminders')
      .set('Authorization', `Bearer ${farhanToken}`)
      .send({ customerId: custARes.body.customer.id, message: 'Nope' });
    expect(customerSend.status).toBe(403);

    const ownerMy = await request(app)
      .get('/api/reminders/my')
      .set('Authorization', `Bearer ${ownerAToken}`);
    expect(ownerMy.status).toBe(403);
  });
});
