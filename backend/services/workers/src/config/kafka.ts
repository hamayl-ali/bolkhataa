import { Kafka, logLevel, type Consumer, type KafkaConfig, type Producer } from 'kafkajs';
import {
  KAFKA_TOPICS,
  type KafkaEventEnvelope,
  type KafkaTopic,
} from '@bolkhata/shared';

export interface KafkaClientOptions {
  readonly clientId?: string;
  readonly brokers: string[];
  readonly connectionTimeout?: number;
  readonly requestTimeout?: number;
}

export interface RetryAndDlqOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly sourceTopic: KafkaTopic;
  readonly consumerGroup: string;
  readonly producer: Producer;
  readonly envelope: KafkaEventEnvelope<unknown>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetry?: (attempt: number, error: Error, delayMs: number) => void;
}

export interface DlqEventPayload {
  readonly originalTopic: KafkaTopic;
  readonly consumerGroup: string;
  readonly originalEventId: string;
  readonly originalEventType: string;
  readonly errorMessage: string;
  readonly attempts: number;
  readonly failedAt: string;
  readonly originalPayload: unknown;
}

export const ALL_KAFKA_TOPICS: readonly KafkaTopic[] = [
  KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
  KAFKA_TOPICS.COMMAND_INTERPRETED,
  KAFKA_TOPICS.COMMAND_CONFIRMED,
  KAFKA_TOPICS.DOMAIN_EVENTS,
  KAFKA_TOPICS.DEAD_LETTER,
];

export function createKafkaClient(options: KafkaClientOptions): Kafka {
  const config: KafkaConfig = {
    clientId: options.clientId ?? 'bolkhata-workers',
    brokers: options.brokers,
    connectionTimeout: options.connectionTimeout ?? 5_000,
    requestTimeout: options.requestTimeout ?? 15_000,
    logLevel: logLevel.WARN,
    retry: {
      initialRetryTime: 300,
      retries: 5,
    },
  };
  return new Kafka(config);
}

export async function ensureKafkaTopics(
  kafka: Kafka,
  numPartitions = 3,
  replicationFactor = 1,
): Promise<void> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = ALL_KAFKA_TOPICS.filter((topic) => !existing.has(topic));
    if (missing.length > 0) {
      await admin.createTopics({
        waitForLeaders: true,
        topics: missing.map((topic) => ({
          topic,
          numPartitions,
          replicationFactor,
        })),
      });
    }
  } finally {
    await admin.disconnect();
  }
}

export async function publishEvent<TPayload>(
  producer: Producer,
  topic: KafkaTopic,
  envelope: KafkaEventEnvelope<TPayload>,
): Promise<void> {
  if (!envelope.tenantId || envelope.tenantId.trim().length === 0) {
    throw new Error('Cannot publish Kafka event without a valid tenantId');
  }
  if (!envelope.eventId || envelope.eventId.trim().length === 0) {
    throw new Error('Cannot publish Kafka event without a valid eventId');
  }

  await producer.send({
    topic,
    messages: [
      {
        key: envelope.tenantId,
        value: JSON.stringify(envelope),
        headers: {
          eventId: envelope.eventId,
          tenantId: envelope.tenantId,
          requestId: envelope.requestId,
          eventType: envelope.eventType,
        },
      },
    ],
  });
}

export function parseEventEnvelope<TPayload = unknown>(
  rawValue: Buffer | string | null | undefined,
): KafkaEventEnvelope<TPayload> {
  if (!rawValue) {
    throw new Error('Kafka message value is empty');
  }
  const text = Buffer.isBuffer(rawValue) ? rawValue.toString('utf8') : rawValue;
  const parsed = JSON.parse(text) as Partial<KafkaEventEnvelope<TPayload>>;

  if (
    typeof parsed.eventId !== 'string' ||
    typeof parsed.tenantId !== 'string' ||
    typeof parsed.requestId !== 'string' ||
    typeof parsed.eventType !== 'string' ||
    typeof parsed.occurredAt !== 'string'
  ) {
    throw new Error('Kafka message does not match KafkaEventEnvelope contract');
  }

  return parsed as KafkaEventEnvelope<TPayload>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function withRetryAndDlq<T>(
  operation: () => Promise<T>,
  options: RetryAndDlqOptions,
): Promise<{ ok: true; value: T } | { ok: false; dlqPublished: true; error: Error }> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: Error = new Error('Unknown error');

  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    try {
      const value = await operation();
      return { ok: true, value };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt <= maxRetries) {
        const delayMs = baseDelayMs * 2 ** (attempt - 1);
        options.onRetry?.(attempt, lastError, delayMs);
        await sleep(delayMs);
      }
    }
  }

  const dlqEnvelope: KafkaEventEnvelope<DlqEventPayload> = {
    eventId: `dlq:${options.consumerGroup}:${options.envelope.eventId}`,
    eventType: 'dlq.event',
    tenantId: options.envelope.tenantId,
    requestId: options.envelope.requestId,
    occurredAt: new Date().toISOString(),
    payload: {
      originalTopic: options.sourceTopic,
      consumerGroup: options.consumerGroup,
      originalEventId: options.envelope.eventId,
      originalEventType: options.envelope.eventType,
      errorMessage: lastError.message,
      attempts: maxRetries + 1,
      failedAt: new Date().toISOString(),
      originalPayload: options.envelope.payload,
    },
  };

  await publishEvent(options.producer, KAFKA_TOPICS.DEAD_LETTER, dlqEnvelope);

  return { ok: false, dlqPublished: true, error: lastError };
}

export async function createConnectedConsumer(
  kafka: Kafka,
  groupId: string,
  topics: readonly KafkaTopic[],
): Promise<Consumer> {
  const consumer = kafka.consumer({ groupId });
  await consumer.connect();
  for (const topic of topics) {
    await consumer.subscribe({ topic, fromBeginning: false });
  }
  return consumer;
}
