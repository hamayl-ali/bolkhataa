import { randomUUID } from 'node:crypto';
import type { Kafka, Producer } from 'kafkajs';
import type { Logger } from 'pino';
import {
  CONSUMER_GROUPS,
  KAFKA_TOPICS,
  type BusinessAction,
  type KafkaEventEnvelope,
} from '@bolkhata/shared';
import {
  createConnectedConsumer,
  parseEventEnvelope,
  publishEvent,
  withRetryAndDlq,
} from '../config/kafka.js';
import { runIdempotently, type IdempotencyStore } from '../core/idempotency.js';

export interface CommandConfirmedPayload {
  readonly commandId: string;
  readonly pendingActionId: string;
  readonly ownerId: string;
  readonly actions: readonly BusinessAction[];
}

export interface ActionExecutionResult {
  readonly domainEventType: string;
  readonly entityId?: string;
  readonly customerId?: string;
  readonly data: Record<string, unknown>;
}

export type ActionExecutorFn = (params: {
  readonly tenantId: string;
  readonly requestId: string;
  readonly ownerId: string;
  readonly commandId: string;
  readonly action: BusinessAction;
}) => Promise<ActionExecutionResult>;

export interface DomainEventPayload {
  readonly commandId: string;
  readonly pendingActionId: string;
  readonly ownerId: string;
  readonly actionType: BusinessAction['type'];
  readonly entityId?: string;
  readonly customerId?: string;
  readonly data: Record<string, unknown>;
}

export interface ExecutorWorkerDeps {
  readonly executeAction: ActionExecutorFn;
  readonly producer: Producer;
  readonly idempotency: IdempotencyStore;
  readonly logger: Logger;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function handleCommandConfirmed(
  envelope: KafkaEventEnvelope<CommandConfirmedPayload>,
  deps: ExecutorWorkerDeps,
): Promise<{ skipped: boolean; results: ActionExecutionResult[] }> {
  const outcome = await withRetryAndDlq(
    async () =>
      runIdempotently(
        deps.idempotency,
        {
          eventId: envelope.eventId,
          consumerGroup: CONSUMER_GROUPS.ACTION_EXECUTORS,
          tenantId: envelope.tenantId,
          topic: KAFKA_TOPICS.COMMAND_CONFIRMED,
        },
        async () => {
          const results: ActionExecutionResult[] = [];

          for (const action of envelope.payload.actions) {
            const execResult = await deps.executeAction({
              tenantId: envelope.tenantId,
              requestId: envelope.requestId,
              ownerId: envelope.payload.ownerId,
              commandId: envelope.payload.commandId,
              action,
            });
            results.push(execResult);

            const domainEnvelope: KafkaEventEnvelope<DomainEventPayload> = {
              eventId: randomUUID(),
              eventType: execResult.domainEventType,
              tenantId: envelope.tenantId,
              requestId: envelope.requestId,
              occurredAt: new Date().toISOString(),
              payload: {
                commandId: envelope.payload.commandId,
                pendingActionId: envelope.payload.pendingActionId,
                ownerId: envelope.payload.ownerId,
                actionType: action.type,
                entityId: execResult.entityId,
                customerId: execResult.customerId,
                data: execResult.data,
              },
            };

            await publishEvent(deps.producer, KAFKA_TOPICS.DOMAIN_EVENTS, domainEnvelope);
          }

          deps.logger.info(
            {
              requestId: envelope.requestId,
              tenantId: envelope.tenantId,
              eventId: envelope.eventId,
              executedActions: results.length,
            },
            'Confirmed actions executed and domain events published',
          );

          return results;
        },
      ),
    {
      sourceTopic: KAFKA_TOPICS.COMMAND_CONFIRMED,
      consumerGroup: CONSUMER_GROUPS.ACTION_EXECUTORS,
      producer: deps.producer,
      envelope,
      maxRetries: deps.maxRetries,
      baseDelayMs: deps.baseDelayMs,
      sleep: deps.sleep,
      onRetry: (attempt, err, delayMs) => {
        deps.logger.warn(
          {
            requestId: envelope.requestId,
            tenantId: envelope.tenantId,
            eventId: envelope.eventId,
            attempt,
            delayMs,
            err: err.message,
          },
          'Retrying action executor message',
        );
      },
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
      'Action executor moved event to DLQ',
    );
    return { skipped: false, results: [] };
  }

  return outcome.value.skipped
    ? { skipped: true, results: [] }
    : { skipped: false, results: outcome.value.result };
}

export async function startExecutorWorker(
  kafka: Kafka,
  deps: ExecutorWorkerDeps,
): Promise<{ stop: () => Promise<void> }> {
  const consumer = await createConnectedConsumer(kafka, CONSUMER_GROUPS.ACTION_EXECUTORS, [
    KAFKA_TOPICS.COMMAND_CONFIRMED,
  ]);

  await consumer.run({
    eachMessage: async ({ message }) => {
      const envelope = parseEventEnvelope<CommandConfirmedPayload>(message.value);
      await handleCommandConfirmed(envelope, deps);
    },
  });

  deps.logger.info(
    { groupId: CONSUMER_GROUPS.ACTION_EXECUTORS, topic: KAFKA_TOPICS.COMMAND_CONFIRMED },
    'Action executor worker started',
  );

  return {
    stop: async () => {
      await consumer.disconnect();
    },
  };
}
