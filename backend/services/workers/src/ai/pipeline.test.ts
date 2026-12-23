import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import type { Producer } from 'kafkajs';
import {
  CONSUMER_GROUPS,
  KAFKA_TOPICS,
  type KafkaEventEnvelope,
} from '@bolkhata/shared';
import { MockSttAdapter } from './stt.adapter.js';
import { MockTranslateAdapter } from './translate.adapter.js';
import { MockNluAdapter, type NluAdapter } from './nlu.adapter.js';
import { VoiceAiPipeline } from './pipeline.js';
import { InMemoryIdempotencyStore, runIdempotently } from '../core/idempotency.js';
import { withRetryAndDlq } from '../config/kafka.js';
import {
  handleVoiceCommandReceived,
  type VoiceCommandReceivedPayload,
} from '../workers/pipeline.worker.js';
import {
  dashboardSummaryCacheKey,
  handleDomainEventNotification,
} from '../workers/notification.worker.js';
import {
  handleAuditEvent,
  InMemoryAuditStore,
  maskPhoneNumber,
} from '../workers/audit.worker.js';

const silentLogger = pino({ enabled: false });

function createMockPipeline(nlu: NluAdapter = new MockNluAdapter()): VoiceAiPipeline {
  return new VoiceAiPipeline({
    stt: new MockSttAdapter(),
    translate: new MockTranslateAdapter(),
    nlu,
  });
}

function createFakeProducer() {
  const sent: Array<{
    topic: string;
    messages: Array<{
      key?: string;
      value?: string;
      headers?: Record<string, string>;
    }>;
  }> = [];

  const producer = {
    send: vi.fn(async (record: (typeof sent)[number]) => {
      sent.push(record);
      return [];
    }),
  } as unknown as Producer;

  return { producer, sent };
}

describe('VoiceAiPipeline (4-stage Free/OSS pipeline)', () => {
  it('runs Stages A -> B -> C -> D for native Urdu invoice command', async () => {
    const pipeline = createMockPipeline();
    const res = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'احمد کے لیے پانچ ہزار روپے کا بل بنا دو',
    });

    expect(res.language).toBe('urd');
    expect(res.englishText).toContain('Ahmed');
    expect(res.interpreted.status).toBe('ready');
    expect(res.interpreted.actions).toHaveLength(1);
    expect(res.interpreted.actions[0]).toMatchObject({
      type: 'CREATE_INVOICE',
      customerName: 'Ahmed',
      totalAmount: 5000,
    });
    expect(res.validationError).toBeUndefined();
  });

  it('parses multi-action sentence into ordered validated actions', async () => {
    const pipeline = createMockPipeline();
    const res = await pipeline.execute({
      language: 'urd',
      mockTranscript:
        'Give Mr. Ahmed Rs. 500 off his last bill, and tell me who my best customer is this month',
    });

    expect(res.interpreted.status).toBe('ready');
    expect(res.interpreted.actions).toEqual([
      {
        type: 'APPLY_DISCOUNT',
        customerName: 'Ahmed',
        amount: 500,
      },
      {
        type: 'QUERY_BEST_CUSTOMER',
        period: 'month',
      },
    ]);
  });

  it('handles spoken self-corrections using the final corrected amount', async () => {
    const pipeline = createMockPipeline();
    const res = await pipeline.execute({
      language: 'pan',
      mockTranscript: 'Ahmed paid Rs. 5,000, no make it 6,000',
    });

    expect(res.interpreted.status).toBe('ready');
    expect(res.interpreted.actions).toEqual([
      {
        type: 'RECORD_PAYMENT',
        customerName: 'Ahmed',
        amount: 6000,
      },
    ]);
  });

  it('parses line-item invoice, stock update, add customer, reminder, and sales/dues/stock queries', async () => {
    const pipeline = createMockPipeline();

    const invoice = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'Make a bill for Ali for 2 bags of flour at Rs. 1,500 each',
    });
    expect(invoice.interpreted.actions[0]).toEqual({
      type: 'CREATE_INVOICE',
      customerName: 'Ali',
      items: [{ name: 'flour', quantity: 2, unitPrice: 1500 }],
      totalAmount: 3000,
    });

    const stock = await pipeline.execute({
      language: 'pbt',
      mockTranscript: 'Add 20 bags of sugar to stock at Rs. 150',
    });
    expect(stock.interpreted.actions[0]).toEqual({
      type: 'UPSERT_STOCK',
      itemName: 'sugar',
      quantityDelta: 20,
      unit: 'bags',
      unitPrice: 150,
    });

    const customer = await pipeline.execute({
      language: 'snd',
      mockTranscript: 'Add new customer Sara with phone 0300-1234567',
    });
    expect(customer.interpreted.actions[0]).toEqual({
      type: 'ADD_CUSTOMER',
      name: 'Sara',
      phone: '0300-1234567',
    });

    const reminder = await pipeline.execute({
      language: 'skr',
      mockTranscript: 'Send a payment reminder to Bilal',
    });
    expect(reminder.interpreted.actions[0]).toEqual({
      type: 'SEND_REMINDER',
      customerName: 'Bilal',
    });

    const sales = await pipeline.execute({
      language: 'bal',
      mockTranscript: 'How much did I sell today?',
    });
    expect(sales.interpreted.actions[0]).toEqual({
      type: 'QUERY_SALES_SUMMARY',
      period: 'today',
    });

    const dues = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'How much does Ahmed owe?',
    });
    expect(dues.interpreted.actions[0]).toEqual({
      type: 'QUERY_PENDING_DUES',
      customerName: 'Ahmed',
    });

    const stockQuery = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'How much sugar is left in stock?',
    });
    expect(stockQuery.interpreted.actions[0]).toEqual({
      type: 'QUERY_STOCK_STATUS',
      itemName: 'sugar',
    });
  });

  it('requests clarification when amount is missing', async () => {
    const pipeline = createMockPipeline();
    const res = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'Record payment from Ahmed',
    });

    expect(res.interpreted.status).toBe('needs_clarification');
    expect(res.interpreted.actions).toEqual([]);
    expect(res.interpreted.clarificationQuestion).toBeTruthy();
  });

  it('requests clarification when STT confidence is too low', async () => {
    const pipeline = createMockPipeline();
    const res = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'Ahmed paid 5000',
      mockConfidence: 0.25,
    });

    expect(res.interpreted.status).toBe('needs_clarification');
    expect(res.interpreted.actions).toEqual([]);
    expect(res.interpreted.clarificationQuestion).toContain('repeat');
  });

  it('honestly refuses unsupported requests with "I cannot do this yet"', async () => {
    const pipeline = createMockPipeline();
    const res = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'Book me a flight to Lahore tomorrow',
    });

    expect(res.interpreted.status).toBe('unsupported');
    expect(res.interpreted.actions).toEqual([]);
    expect(res.interpreted.unsupportedReason).toBe('I cannot do this yet');
  });

  it('Stage D rejects rogue LLM action (DROP_TABLE) and never returns unvalidated output', async () => {
    const rogueNlu: NluAdapter = {
      name: 'rogue-llm',
      parseIntent: async () => ({
        status: 'ready',
        confidence: 0.99,
        actions: [{ type: 'DROP_TABLE', table: 'invoices' }],
      }),
    };

    const pipeline = createMockPipeline(rogueNlu);
    const res = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'Delete everything',
    });

    expect(res.interpreted.status).toBe('unsupported');
    expect(res.interpreted.actions).toEqual([]);
    expect(res.interpreted.unsupportedReason).toBe('I cannot do this yet');
    expect(res.validationError?.code).toBe('UNSUPPORTED_ACTION');
    expect(res.validationError?.issues.length).toBeGreaterThan(0);
  });

  it('Stage D rejects negative/invalid amounts from LLM into safe needs_clarification', async () => {
    const badAmountNlu: NluAdapter = {
      name: 'bad-amount-llm',
      parseIntent: async () => ({
        status: 'ready',
        confidence: 0.9,
        actions: [{ type: 'RECORD_PAYMENT', customerName: 'Ahmed', amount: -500 }],
      }),
    };

    const pipeline = createMockPipeline(badAmountNlu);
    const res = await pipeline.execute({
      language: 'urd',
      mockTranscript: 'Ahmed paid minus 500',
    });

    expect(res.interpreted.status).toBe('needs_clarification');
    expect(res.interpreted.actions).toEqual([]);
    expect(res.validationError?.code).toBe('SCHEMA_VALIDATION_FAILED');
  });
});

describe('Idempotency, Retry/DLQ, and Kafka Workers', () => {
  it('deduplicates replayed events per (eventId, consumerGroup) while allowing other groups', async () => {
    const store = new InMemoryIdempotencyStore();
    let count = 0;

    const first = await runIdempotently(
      store,
      { eventId: 'evt-1', consumerGroup: CONSUMER_GROUPS.PIPELINE_WORKERS, tenantId: 't-1' },
      async () => {
        count += 1;
        return 'ok';
      },
    );
    const replay = await runIdempotently(
      store,
      { eventId: 'evt-1', consumerGroup: CONSUMER_GROUPS.PIPELINE_WORKERS, tenantId: 't-1' },
      async () => {
        count += 1;
        return 'ok';
      },
    );
    const otherGroup = await runIdempotently(
      store,
      { eventId: 'evt-1', consumerGroup: CONSUMER_GROUPS.AUDIT_WORKERS, tenantId: 't-1' },
      async () => {
        count += 1;
        return 'ok';
      },
    );

    expect(first.skipped).toBe(false);
    expect(replay.skipped).toBe(true);
    expect(otherGroup.skipped).toBe(false);
    expect(count).toBe(2);
  });

  it('retries transient failures and publishes permanent failures to dlq.events with tenantId key', async () => {
    const { producer, sent } = createFakeProducer();
    const envelope: KafkaEventEnvelope<{ foo: string }> = {
      eventId: 'evt-fail-1',
      eventType: 'voice.command.received',
      tenantId: 'tenant-42',
      requestId: 'req-99',
      occurredAt: new Date().toISOString(),
      payload: { foo: 'bar' },
    };

    // Transient failure succeeds on attempt 2
    let transientCalls = 0;
    const transientOutcome = await withRetryAndDlq(
      async () => {
        transientCalls += 1;
        if (transientCalls < 2) throw new Error('transient network blip');
        return 'recovered';
      },
      {
        maxRetries: 2,
        baseDelayMs: 1,
        sleep: async () => undefined,
        sourceTopic: KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
        consumerGroup: CONSUMER_GROUPS.PIPELINE_WORKERS,
        producer,
        envelope,
      },
    );
    expect(transientOutcome).toEqual({ ok: true, value: 'recovered' });
    expect(sent).toHaveLength(0);

    // Permanent failure routes to dlq.events
    let permanentCalls = 0;
    const permanentOutcome = await withRetryAndDlq(
      async () => {
        permanentCalls += 1;
        throw new Error('permanent parse explosion');
      },
      {
        maxRetries: 2,
        baseDelayMs: 1,
        sleep: async () => undefined,
        sourceTopic: KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
        consumerGroup: CONSUMER_GROUPS.PIPELINE_WORKERS,
        producer,
        envelope,
      },
    );

    expect(permanentOutcome.ok).toBe(false);
    expect(permanentCalls).toBe(3);
    expect(sent).toHaveLength(1);
    expect(sent[0].topic).toBe(KAFKA_TOPICS.DEAD_LETTER);
    expect(sent[0].messages[0].key).toBe('tenant-42');
    expect(sent[0].messages[0].headers?.requestId).toBe('req-99');
  });

  it('pipeline worker publishes command.interpreted with tenantId key and skips replay', async () => {
    const { producer, sent } = createFakeProducer();
    const idempotency = new InMemoryIdempotencyStore();
    const pipeline = createMockPipeline();

    const envelope: KafkaEventEnvelope<VoiceCommandReceivedPayload> = {
      eventId: 'evt-voice-1',
      eventType: 'voice.command.received',
      tenantId: 'tenant-A',
      requestId: 'req-A',
      occurredAt: new Date().toISOString(),
      payload: {
        commandId: 'cmd-1',
        ownerId: 'owner-1',
        language: 'urd',
        mockTranscript: 'Ahmed paid Rs. 3,000',
      },
    };

    const first = await handleVoiceCommandReceived(envelope, {
      pipeline,
      producer,
      idempotency,
      logger: silentLogger,
      sleep: async () => undefined,
    });
    const replay = await handleVoiceCommandReceived(envelope, {
      pipeline,
      producer,
      idempotency,
      logger: silentLogger,
      sleep: async () => undefined,
    });

    expect(first.skipped).toBe(false);
    expect(replay.skipped).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].topic).toBe(KAFKA_TOPICS.COMMAND_INTERPRETED);
    expect(sent[0].messages[0].key).toBe('tenant-A');
    expect(sent[0].messages[0].headers?.tenantId).toBe('tenant-A');
    expect(sent[0].messages[0].headers?.requestId).toBe('req-A');
  });

  it('notification worker invalidates dashboard:summary:<tenantId> and audit worker masks phone PII', async () => {
    const { producer } = createFakeProducer();
    const idempotency = new InMemoryIdempotencyStore();
    const deletedKeys: string[] = [];
    const notified: string[] = [];

    const domainEnvelope: KafkaEventEnvelope<{
      commandId: string;
      pendingActionId: string;
      ownerId: string;
      actionType: 'RECORD_PAYMENT';
      customerId: string;
      data: Record<string, unknown>;
    }> = {
      eventId: 'evt-dom-1',
      eventType: 'payment.recorded',
      tenantId: 'tenant-B',
      requestId: 'req-B',
      occurredAt: new Date().toISOString(),
      payload: {
        commandId: 'cmd-2',
        pendingActionId: 'pa-2',
        ownerId: 'owner-2',
        actionType: 'RECORD_PAYMENT',
        customerId: 'cust-9',
        data: { phone: '0300-1234567', amount: 3000 },
      },
    };

    const notifRes = await handleDomainEventNotification(domainEnvelope, {
      redis: {
        del: async (key: string) => {
          deletedKeys.push(key);
          return 1;
        },
      },
      notify: async (n) => {
        notified.push(`${n.tenantId}:${n.eventType}`);
      },
      producer,
      idempotency,
      logger: silentLogger,
    });

    expect(notifRes.cacheInvalidated).toBe(true);
    expect(deletedKeys).toEqual([dashboardSummaryCacheKey('tenant-B')]);
    expect(notified).toEqual(['tenant-B:payment.recorded']);

    const auditStore = new InMemoryAuditStore();
    await handleAuditEvent(KAFKA_TOPICS.DOMAIN_EVENTS, domainEnvelope, {
      auditStore,
      producer,
      idempotency,
      logger: silentLogger,
    });

    expect(auditStore.records).toHaveLength(1);
    expect(auditStore.records[0].requestId).toBe('req-B');
    expect(maskPhoneNumber('0300-1234567')).toBe('0300-***4567');
    expect(
      (auditStore.records[0].maskedPayload as { data: { phone: string } }).data.phone,
    ).toBe('0300-***4567');
  });
});
