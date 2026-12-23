import type { Kafka, Producer } from 'kafkajs';
import type { Logger } from 'pino';
import {
  CONSUMER_GROUPS,
  KAFKA_TOPICS,
  type KafkaEventEnvelope,
} from '@bolkhata/shared';
import {
  createConnectedConsumer,
  parseEventEnvelope,
  withRetryAndDlq,
} from '../config/kafka.js';
import { runIdempotently, type IdempotencyStore } from '../core/idempotency.js';
import type { DomainEventPayload } from './executor.worker.js';

export interface RedisCacheClient {
  del(key: string): Promise<number>;
}

export type NotificationCallback = (notification: {
  readonly tenantId: string;
  readonly requestId: string;
  readonly eventType: string;
  readonly customerId?: string;
  readonly payload: DomainEventPayload;
}) => Promise<void>;

export interface NotificationWorkerDeps {
  readonly redis: RedisCacheClient | null;
  readonly notify: NotificationCallback;
  readonly producer: Producer;
  readonly idempotency: IdempotencyStore;
  readonly logger: Logger;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const CACHE_INVALIDATING_EVENTS = new Set([
  'invoice.created',
  'invoice.updated',
  'payment.recorded',
  'discount.applied',
  'stock.updated',
  'customer.created',
]);

export function dashboardSummaryCacheKey(tenantId: string): string {
  return `dashboard:summary:${tenantId}`;
}

export async function handleDomainEventNotification(
  envelope: KafkaEventEnvelope<DomainEventPayload>,
  deps: NotificationWorkerDeps,
): Promise<{ skipped: boolean; cacheInvalidated: boolean }> {
  const outcome = await withRetryAndDlq(
    async () =>
      runIdempotently(
        deps.idempotency,
        {
          eventId: envelope.eventId,
          consumerGroup: CONSUMER_GROUPS.NOTIFICATION_WORKERS,
          tenantId: envelope.tenantId,
          topic: KAFKA_TOPICS.DOMAIN_EVENTS,
        },
        async () => {
          let cacheInvalidated = false;

          if (deps.redis && CACHE_INVALIDATING_EVENTS.has(envelope.eventType)) {
            const key = dashboardSummaryCacheKey(envelope.tenantId);
            try {
              await deps.redis.del(key);
              cacheInvalidated = true;
            } catch (err) {
              deps.logger.warn(
                {
                  requestId: envelope.requestId,
                  tenantId: envelope.tenantId,
                  key,
                  err: err instanceof Error ? err.message : String(err),
                },
                'Redis cache invalidation failed; continuing with graceful degradation',
              );
            }
          }

          await deps.notify({
            tenantId: envelope.tenantId,
            requestId: envelope.requestId,
            eventType: envelope.eventType,
            customerId: envelope.payload.customerId,
            payload: envelope.payload,
          });

          deps.logger.info(
            {
              requestId: envelope.requestId,
              tenantId: envelope.tenantId,
              eventId: envelope.eventId,
              eventType: envelope.eventType,
              cacheInvalidated,
            },
            'Domain event notification dispatched',
          );

          return cacheInvalidated;
        },
      ),
    {
      sourceTopic: KAFKA_TOPICS.DOMAIN_EVENTS,
      consumerGroup: CONSUMER_GROUPS.NOTIFICATION_WORKERS,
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
      'Notification worker moved event to DLQ',
    );
    return { skipped: false, cacheInvalidated: false };
  }

  return outcome.value.skipped
    ? { skipped: true, cacheInvalidated: false }
    : { skipped: false, cacheInvalidated: outcome.value.result };
}

export async function startNotificationWorker(
  kafka: Kafka,
  deps: NotificationWorkerDeps,
): Promise<{ stop: () => Promise<void> }> {
  const consumer = await createConnectedConsumer(kafka, CONSUMER_GROUPS.NOTIFICATION_WORKERS, [
    KAFKA_TOPICS.DOMAIN_EVENTS,
  ]);

  await consumer.run({
    eachMessage: async ({ message }) => {
      const envelope = parseEventEnvelope<DomainEventPayload>(message.value);
      await handleDomainEventNotification(envelope, deps);
    },
  });

  deps.logger.info(
    { groupId: CONSUMER_GROUPS.NOTIFICATION_WORKERS, topic: KAFKA_TOPICS.DOMAIN_EVENTS },
    'Notification worker started',
  );

  return {
    stop: async () => {
      await consumer.disconnect();
    },
  };
}
