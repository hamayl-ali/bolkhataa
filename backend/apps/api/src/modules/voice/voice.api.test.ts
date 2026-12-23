import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestIdMiddleware } from '../../core/middleware/requestId.js';
import type {
  CommandStatusPayload,
  CustomerNotificationPayload,
  RealtimeEmitter,
} from '../../realtime/socket.js';
import { signAccessToken } from '../auth/jwt.service.js';
import {
  ActionExecutionError,
  ActionExecutorService,
  type ActionHandlers,
} from '../actions/action-executor.service.js';
import { AuditLogModel } from '../audit/audit.model.js';
import { createAuditRouter } from '../audit/audit.routes.js';
import { AuditService } from '../audit/audit.service.js';
import { PendingActionModel } from './pending-action.model.js';
import { createVoiceRouter } from './voice.routes.js';
import { VoiceService, type VoiceEventPublisher } from './voice.service.js';

class SpyRealtimeEmitter implements RealtimeEmitter {
  readonly commandStatuses: Array<{ tenantId: string; payload: CommandStatusPayload }> = [];
  readonly customerNotifications: Array<{
    customerPhone: string;
    payload: CustomerNotificationPayload;
  }> = [];

  emitCommandStatus(tenantId: string, payload: CommandStatusPayload): void {
    this.commandStatuses.push({ tenantId, payload });
  }

  emitCustomerNotification(
    customerPhone: string,
    payload: CustomerNotificationPayload,
  ): void {
    this.customerNotifications.push({ customerPhone, payload });
  }
}

function makeOwnerToken(tenantId: string, userId = 'owner-1', phone = '03001234567'): string {
  return signAccessToken({
    userId,
    tenantId,
    role: 'owner',
    phone,
  });
}

function makeCustomerToken(tenantId: string, phone = '03211234567'): string {
  return signAccessToken({
    userId: 'cust-1',
    tenantId,
    role: 'customer',
    phone,
  });
}

describe('Voice Pipeline, Action Executor & Audit API', () => {
  let mongod: MongoMemoryServer;
  let uploadDir: string;
  let realtime: SpyRealtimeEmitter;
  let auditService: AuditService;
  let createInvoiceSpy: ReturnType<typeof vi.fn>;
  let recordPaymentSpy: ReturnType<typeof vi.fn>;
  let querySalesSummarySpy: ReturnType<typeof vi.fn>;
  let actionExecutor: ActionExecutorService;
  let app: express.Express;

  const tenantA = 'tenant-alpha';
  const tenantB = 'tenant-beta';
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bolkhata-voice-test-'));
    tokenA = makeOwnerToken(tenantA);
    tokenB = makeOwnerToken(tenantB, 'owner-2', '03009998877');
  }, 30_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await PendingActionModel.deleteMany({}, { bypassTenant: true });
    await AuditLogModel.deleteMany({}, { bypassTenant: true });

    realtime = new SpyRealtimeEmitter();
    auditService = new AuditService();
    createInvoiceSpy = vi.fn().mockResolvedValue({ invoiceNumber: 'INV-1001', totalAmount: 500 });
    recordPaymentSpy = vi.fn().mockResolvedValue({ paymentId: 'PAY-2001', amount: 1000 });
    querySalesSummarySpy = vi.fn().mockResolvedValue({ totalSales: 15000, period: 'today' });

    const handlers: ActionHandlers = {
      createInvoice: createInvoiceSpy,
      recordPayment: recordPaymentSpy,
      querySalesSummary: querySalesSummarySpy,
    };

    actionExecutor = new ActionExecutorService(handlers);

    const voiceService = new VoiceService({
      aiMode: 'mock',
      actionExecutor,
      auditService,
      realtime,
    });

    app = express();
    app.use(express.json());
    app.use(requestIdMiddleware);
    app.use(
      '/api/voice',
      createVoiceRouter({
        voiceService,
        uploadOptions: { storage: 'disk', uploadDir },
      }),
    );
    app.use('/api/audit', createAuditRouter({ auditService }));
  });

  it('creates pending action from mock voice, blocks execution before confirm, then executes and writes audit log on confirm', async () => {
    const submit = await request(app)
      .post('/api/voice/mock')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        transcript: 'Ali ke naam 500 ka bill bana do',
        language: 'urd',
      });

    expect(submit.status).toBe(201);
    expect(submit.body.command.status).toBe('ready_to_confirm');
    expect(submit.body.command.interpretedCommand.actions).toHaveLength(1);
    expect(submit.body.command.interpretedCommand.actions[0].type).toBe('CREATE_INVOICE');

    // Handler MUST NOT have executed before explicit owner confirmation
    expect(createInvoiceSpy).not.toHaveBeenCalled();

    // Direct unconfirmed execution via ActionExecutorService is also rejected
    await expect(
      actionExecutor.executeActions(
        submit.body.command.interpretedCommand.actions,
        {
          tenantId: tenantA,
          userId: 'owner-1',
          requestId: 'req-unconfirmed',
          commandId: submit.body.command.commandId,
        },
        { confirmed: false },
      ),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'CONFIRMATION_REQUIRED',
    });

    // Unknown action types are rejected by schema validation
    await expect(
      actionExecutor.executeActions(
        [{ type: 'DROP_DATABASE', target: 'all' }],
        {
          tenantId: tenantA,
          userId: 'owner-1',
          requestId: 'req-unknown',
          commandId: 'cmd-unknown',
        },
        { confirmed: true },
      ),
    ).rejects.toBeInstanceOf(ActionExecutionError);

    const commandId = submit.body.command.commandId as string;

    // Confirm executes action and emits Socket.IO done
    const confirm = await request(app)
      .post(`/api/voice/commands/${commandId}/confirm`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});

    expect(confirm.status).toBe(200);
    expect(confirm.body.command.status).toBe('executed');
    expect(confirm.body.command.executionResult.executedCount).toBe(1);
    expect(createInvoiceSpy).toHaveBeenCalledTimes(1);

    const doneEvent = realtime.commandStatuses.find(
      (e) => e.tenantId === tenantA && e.payload.commandId === commandId && e.payload.status === 'done',
    );
    expect(doneEvent).toBeDefined();

    // Audit log records interpretation + execution, accessible via GET /api/audit
    const auditRes = await request(app)
      .get('/api/audit')
      .set('Authorization', `Bearer ${tokenA}`);

    expect(auditRes.status).toBe(200);
    const eventTypes = auditRes.body.logs.map((l: { eventType: string }) => l.eventType);
    expect(eventTypes).toContain('voice.command.interpreted');
    expect(eventTypes).toContain('voice.command.executed');

    // Tenant B cannot see Tenant A's commands or audit logs
    const tenantBCommands = await request(app)
      .get('/api/voice/commands')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(tenantBCommands.status).toBe(200);
    expect(tenantBCommands.body.commands).toHaveLength(0);

    const tenantBAudit = await request(app)
      .get('/api/audit')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(tenantBAudit.status).toBe(200);
    expect(tenantBAudit.body.logs).toHaveLength(0);
  });

  it('returns 410 Gone and marks command expired when confirmation window has passed', async () => {
    const submit = await request(app)
      .post('/api/voice/mock')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        transcript: 'Record payment 1000 from Ahmed',
        language: 'urd',
      });

    expect(submit.status).toBe(201);
    const commandId = submit.body.command.commandId as string;

    // Force expiresAt into the past
    await PendingActionModel.updateOne(
      { commandId },
      { $set: { expiresAt: new Date(Date.now() - 10_000) } },
    ).setOptions({ bypassTenant: true });

    const confirm = await request(app)
      .post(`/api/voice/commands/${commandId}/confirm`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});

    expect(confirm.status).toBe(410);
    expect(confirm.body.code).toBe('COMMAND_EXPIRED');
    expect(recordPaymentSpy).not.toHaveBeenCalled();

    // Verify stored status was updated to expired
    const listRes = await request(app)
      .get('/api/voice/commands')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(listRes.body.commands[0].status).toBe('expired');

    const expiredEvent = realtime.commandStatuses.find(
      (e) => e.payload.commandId === commandId && e.payload.status === 'expired',
    );
    expect(expiredEvent).toBeDefined();
  });

  it('cancels pending command and prevents subsequent execution', async () => {
    const submit = await request(app)
      .post('/api/voice/mock')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        transcript: 'Create invoice for Bilal 750',
        language: 'pan',
      });

    const commandId = submit.body.command.commandId as string;

    const cancel = await request(app)
      .post(`/api/voice/commands/${commandId}/cancel`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});

    expect(cancel.status).toBe(200);
    expect(cancel.body.command.status).toBe('cancelled');

    const confirmAfterCancel = await request(app)
      .post(`/api/voice/commands/${commandId}/confirm`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});

    expect(confirmAfterCancel.status).toBe(409);
    expect(confirmAfterCancel.body.code).toBe('COMMAND_CANCELLED');
    expect(createInvoiceSpy).not.toHaveBeenCalled();
  });

  it('supports customer disambiguation via selectedCustomerId on confirm', async () => {
    const disambigExecutor = new ActionExecutorService({
      createInvoice: createInvoiceSpy,
      resolveCustomerByName: vi.fn().mockResolvedValue([
        { id: 'cust-ali-1', name: 'Ali Khan', phone: '03001112222' },
        { id: 'cust-ali-2', name: 'Ali Raza', phone: '03003334444' },
      ]),
    });

    const disambigApp = express();
    disambigApp.use(express.json());
    disambigApp.use(requestIdMiddleware);
    disambigApp.use(
      '/api/voice',
      createVoiceRouter({
        voiceService: new VoiceService({
          aiMode: 'mock',
          actionExecutor: disambigExecutor,
          auditService,
          realtime,
        }),
      }),
    );

    const submit = await request(disambigApp)
      .post('/api/voice/mock')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ transcript: 'Create invoice for Ali 500', language: 'urd' });

    expect(submit.status).toBe(201);
    expect(submit.body.command.disambiguationCandidates).toHaveLength(2);
    const commandId = submit.body.command.commandId as string;

    // Missing selectedCustomerId rejected
    const missingSelection = await request(disambigApp)
      .post(`/api/voice/commands/${commandId}/confirm`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});
    expect(missingSelection.status).toBe(400);
    expect(missingSelection.body.code).toBe('DISAMBIGUATION_REQUIRED');

    // Providing selectedCustomerId succeeds and forwards it in context
    const confirmed = await request(disambigApp)
      .post(`/api/voice/commands/${commandId}/confirm`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ selectedCustomerId: 'cust-ali-2' });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.command.status).toBe('executed');
    expect(createInvoiceSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CREATE_INVOICE', totalAmount: 500 }),
      expect.objectContaining({ selectedCustomerId: 'cust-ali-2' }),
    );
  });

  it('executes read-only queries immediately without requiring confirmation', async () => {
    const res = await request(app)
      .post('/api/voice/mock')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        transcript: 'Aaj ki sale kitni hui',
        language: 'urd',
      });

    expect(res.status).toBe(201);
    expect(res.body.command.status).toBe('executed');
    expect(querySalesSummarySpy).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid audio MIME types with 415 and deletes valid audio immediately in mock mode', async () => {
    const badUpload = await request(app)
      .post('/api/voice/upload')
      .set('Authorization', `Bearer ${tokenA}`)
      .attach('audio', Buffer.from('not audio content'), {
        filename: 'malicious.txt',
        contentType: 'text/plain',
      });

    expect(badUpload.status).toBe(415);
    expect(badUpload.body.code).toBe('UNSUPPORTED_AUDIO_TYPE');

    const goodUpload = await request(app)
      .post('/api/voice/upload')
      .set('Authorization', `Bearer ${tokenA}`)
      .field('language', 'urd')
      .field('transcript', 'Create invoice for Usman 900')
      .attach('audio', Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), {
        filename: 'command.webm',
        contentType: 'audio/webm',
      });

    expect(goodUpload.status).toBe(201);
    expect(goodUpload.body.command.status).toBe('ready_to_confirm');

    // Audio retention policy: raw audio file deleted immediately after Stage A
    const remainingFiles = await fs.readdir(uploadDir);
    expect(remainingFiles).toHaveLength(0);
  });

  it('returns 503 Service Unavailable cleanly when Kafka is down in non-mock mode', async () => {
    const downPublisher: VoiceEventPublisher = {
      isAvailable: () => false,
      publishVoiceCommandReceived: vi.fn(),
      publishCommandConfirmed: vi.fn(),
    };

    const kafkaDownApp = express();
    kafkaDownApp.use(express.json());
    kafkaDownApp.use(requestIdMiddleware);
    kafkaDownApp.use(
      '/api/voice',
      createVoiceRouter({
        voiceService: new VoiceService({
          aiMode: 'groq',
          inlineFallback: false,
          publisher: downPublisher,
          actionExecutor,
          auditService,
          realtime,
        }),
        uploadOptions: { storage: 'disk', uploadDir },
      }),
    );

    const res = await request(kafkaDownApp)
      .post('/api/voice/upload')
      .set('Authorization', `Bearer ${tokenA}`)
      .field('language', 'urd')
      .attach('audio', Buffer.from([0x52, 0x49, 0x46, 0x46]), {
        filename: 'voice.wav',
        contentType: 'audio/wav',
      });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('PIPELINE_UNAVAILABLE');

    // Uploaded file was cleaned up even on 503
    const remainingFiles = await fs.readdir(uploadDir);
    expect(remainingFiles).toHaveLength(0);
  });

  it('blocks customer role from owner voice and audit endpoints', async () => {
    const customerToken = makeCustomerToken(tenantA);

    const voiceAttempt = await request(app)
      .post('/api/voice/mock')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ transcript: 'Create invoice for Ali 500', language: 'urd' });

    expect(voiceAttempt.status).toBe(403);
    expect(voiceAttempt.body.code).toBe('FORBIDDEN');

    const auditAttempt = await request(app)
      .get('/api/audit')
      .set('Authorization', `Bearer ${customerToken}`);

    expect(auditAttempt.status).toBe(403);
    expect(auditAttempt.body.code).toBe('FORBIDDEN');
  });
});
