import { randomUUID } from 'node:crypto';
import type { Kafka, Producer } from 'kafkajs';
import type { Logger } from 'pino';
import {
  CONSUMER_GROUPS,
  KAFKA_TOPICS,
  type KafkaEventEnvelope,
  type LanguageCode,
} from '@bolkhata/shared';
import {
  createConnectedConsumer,
  parseEventEnvelope,
  publishEvent,
  withRetryAndDlq,
} from '../config/kafka.js';
import { runIdempotently, type IdempotencyStore } from '../core/idempotency.js';
import type { PipelineExecutionResult, VoiceAiPipeline } from '../ai/pipeline.js';

export interface VoiceCommandReceivedPayload {
  readonly commandId: string;
  readonly ownerId: string;
  readonly language: LanguageCode;
  readonly audioPath?: string;
  readonly mimeType?: string;
  readonly mockTranscript?: string;
  readonly mockConfidence?: number;
}

export interface CommandInterpretedPayload {
  readonly commandId: string;
  readonly ownerId: string;
  readonly result: PipelineExecutionResult;
}

export interface PipelineWorkerDeps {
  readonly pipeline: VoiceAiPipeline;
  readonly producer: Producer;
  readonly idempotency: IdempotencyStore;
  readonly logger: Logger;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function handleVoiceCommandReceived(
  envelope: KafkaEventEnvelope<VoiceCommandReceivedPayload>,
  deps: PipelineWorkerDeps,
): Promise<{ skipped: boolean; result?: PipelineExecutionResult }> {
  const outcome = await withRetryAndDlq(
    async () =>
      runIdempotently(
        deps.idempotency,
        {
          eventId: envelope.eventId,
          consumerGroup: CONSUMER_GROUPS.PIPELINE_WORKERS,
          tenantId: envelope.tenantId,
          topic: KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
        },
        async () => {
          const result = await deps.pipeline.execute({
            language: envelope.payload.language,
            audioPath: envelope.payload.audioPath,
            mimeType: envelope.payload.mimeType,
            mockTranscript: envelope.payload.mockTranscript,
            mockConfidence: envelope.payload.mockConfidence,
          });

          const outEnvelope: KafkaEventEnvelope<CommandInterpretedPayload> = {
            eventId: randomUUID(),
            eventType: 'command.interpreted',
            tenantId: envelope.tenantId,
            requestId: envelope.requestId,
            occurredAt: new Date().toISOString(),
            payload: {
              commandId: envelope.payload.commandId,
              ownerId: envelope.payload.ownerId,
              result,
            },
          };

          await publishEvent(deps.producer, KAFKA_TOPICS.COMMAND_INTERPRETED, outEnvelope);

          deps.logger.info(
            {
              requestId: envelope.requestId,
              tenantId: envelope.tenantId,
              eventId: envelope.eventId,
              commandId: envelope.payload.commandId,
              status: result.interpreted.status,
              actionCount: result.interpreted.actions.length,
              stageTimingsMs: result.stageTimingsMs,
            },
            'Voice command interpreted and published',
          );

          return result;
        },
      ),
    {
      sourceTopic: KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
      consumerGroup: CONSUMER_GROUPS.PIPELINE_WORKERS,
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
          'Retrying pipeline worker message',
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
      'Pipeline worker moved event to DLQ',
    );
    return { skipped: false };
  }

  return outcome.value.skipped
    ? { skipped: true }
    : { skipped: false, result: outcome.value.result };
}

export async function startPipelineWorker(
  kafka: Kafka,
  deps: PipelineWorkerDeps,
): Promise<{ stop: () => Promise<void> }> {
  const consumer = await createConnectedConsumer(kafka, CONSUMER_GROUPS.PIPELINE_WORKERS, [
    KAFKA_TOPICS.VOICE_COMMAND_RECEIVED,
  ]);

  await consumer.run({
    eachMessage: async ({ message }) => {
      const envelope = parseEventEnvelope<VoiceCommandReceivedPayload>(message.value);
      await handleVoiceCommandReceived(envelope, deps);
    },
  });

  deps.logger.info(
    { groupId: CONSUMER_GROUPS.PIPELINE_WORKERS, topic: KAFKA_TOPICS.VOICE_COMMAND_RECEIVED },
    'Pipeline worker started',
  );

  return {
    stop: async () => {
      await consumer.disconnect();
    },
  };
}
