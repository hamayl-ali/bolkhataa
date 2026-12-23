import mongoose, { Schema, type Model } from 'mongoose';
import type { Kafka, Producer } from 'kafkajs';
import type { Logger } from 'pino';
import {
  CONSUMER_GROUPS,
  KAFKA_TOPICS,
  type KafkaEventEnvelope,
  type KafkaTopic,
} from '@bolkhata/shared';
import {
  createConnectedConsumer,
  parseEventEnvelope,
  withRetryAndDlq,
} from '../config/kafka.js';
import { runIdempotently, type IdempotencyStore } from '../core/idempotency.js';

export interface AuditRecord {
  readonly eventId: string;
  readonly tenantId: string;
  readonly requestId: string;
  readonly topic: KafkaTopic;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly maskedPayload: unknown;
}

export interface AuditStore {
  append(record: AuditRecord): Promise<void>;
}

const PHONE_REGEX = /(\+?\d{2,4}[-.\s]?)(\d{3,6})([-.\s]?\d{4})/g;

export function maskPhoneNumber(value: string): string {
  return value.replace(PHONE_REGEX, (_match, prefix: string, _mid: string, suffix: string) => {
    return `${prefix}***${suffix.replace(/^[-.\s]/, '')}`;
  });
}

const REDACTED_KEYS = new Set(['audioBuffer', 'password', 'otp', 'otpCode', 'token', 'refreshToken']);

export function maskSensitivePayload(input: unknown): unknown {
  if (typeof input === 'string') {
    return maskPhoneNumber(input);
  }
  if (Array.isArray(input)) {
    return input.map((item) => maskSensitivePayload(item));
  }
  if (input && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = maskSensitivePayload(val);
      }
    }
    return out;
  }
  return input;
}

export class InMemoryAuditStore implements AuditStore {
  readonly records: AuditRecord[] = [];

  async append(record: AuditRecord): Promise<void> {
    this.records.push(Object.freeze({ ...record }));
  }
}

const AuditRecordSchema = new Schema<AuditRecord>(
  {
    eventId: { type: String, required: true, unique: true },
    tenantId: { type: String, required: true, index: true },
    requestId: { type: String, required: true, index: true },
    topic: { type: String, required: true },
    eventType: { type: String, required: true },
    occurredAt: { type: String, required: true },
    recordedAt: { type: String, required: true },
    maskedPayload: { type: Schema.Types.Mixed, required: true },
  },
  {
    collection: 'audit_logs',
    versionKey: false,
  },
);

AuditRecordSchema.index({ tenantId: 1, recordedAt: -1 });

function getAuditModel(): Model<AuditRecord> {
  return (
    (mongoose.models.AuditLog as Model<AuditRecord> | undefined) ??
    mongoose.model<AuditRecord>('AuditLog', AuditRecordSchema)
  );
}

export class MongoAuditStore implements AuditStore {
  private readonly model: Model<AuditRecord>;

  constructor(model: Model<AuditRecord> = getAuditModel()) {
    this.model = model;
  }

  async append(record: AuditRecord): Promise<void> {
    try {
      await this.model.create(record);
    } catch (err: unknown) {
      const mongoErr = err as { code?: number };
      if (mongoErr.code === 11000) {
        return;
      }
      throw err;
    }
  }
}

export interface AuditWorkerDeps {
  readonly auditStore: AuditStore;
  readonly producer: Producer;
  readonly idempotency: IdempotencyStore;
  readonly logger: Logger;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const AUDITED_TOPICS: readonly KafkaTopic[] = [
  KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
  KAFKA_TOPICS.COMMAND_INTERPRETED,
  KAFKA_TOPICS.COMMAND_CONFIRMED,
  KAFKA_TOPICS.DOMAIN_EVENTS,
];

export async function handleAuditEvent(
  topic: KafkaTopic,
  envelope: KafkaEventEnvelope<unknown>,
  deps: AuditWorkerDeps,
): Promise<{ skipped: boolean }> {
  const outcome = await withRetryAndDlq(
    async () =>
      runIdempotently(
        deps.idempotency,
        {
          eventId: envelope.eventId,
          consumerGroup: CONSUMER_GROUPS.AUDIT_WORKERS,
          tenantId: envelope.tenantId,
          topic,
        },
        async () => {
          const record: AuditRecord = {
            eventId: envelope.eventId,
            tenantId: envelope.tenantId,
            requestId: envelope.requestId,
            topic,
            eventType: envelope.eventType,
            occurredAt: envelope.occurredAt,
            recordedAt: new Date().toISOString(),
            maskedPayload: maskSensitivePayload(envelope.payload),
          };
          await deps.auditStore.append(record);

          deps.logger.info(
            {
              requestId: envelope.requestId,
              tenantId: envelope.tenantId,
              eventId: envelope.eventId,
              topic,
              eventType: envelope.eventType,
            },
            'Immutable audit record persisted',
          );
        },
      ),
    {
      sourceTopic: topic,
      consumerGroup: CONSUMER_GROUPS.AUDIT_WORKERS,
      producer: deps.producer,
      envelope,
      maxRetries: deps.maxRetries,
      baseDelayMs: deps.baseDelayMs,
      sleep: deps.sleep,
    },
  );

  if (!outcome.ok) {
    deps.logger.error(
      {
        requestId: envelope.requestId,
        tenantId: envelope.tenantId,
        eventId: envelope.eventId,
        err: outcome.error.message,
      },
      'Audit worker moved event to DLQ',
    );
    return { skipped: false };
  }

  return { skipped: outcome.value.skipped };
}

export async function startAuditWorker(
  kafka: Kafka,
  deps: AuditWorkerDeps,
): Promise<{ stop: () => Promise<void> }> {
  const consumer = await createConnectedConsumer(
    kafka,
    CONSUMER_GROUPS.AUDIT_WORKERS,
    AUDITED_TOPICS,
  );

  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      const envelope = parseEventEnvelope<unknown>(message.value);
      await handleAuditEvent(topic as KafkaTopic, envelope, deps);
    },
  });

  deps.logger.info(
    { groupId: CONSUMER_GROUPS.AUDIT_WORKERS, topics: AUDITED_TOPICS },
    'Audit worker started',
  );

  return {
    stop: async () => {
      await consumer.disconnect();
    },
  };
}
