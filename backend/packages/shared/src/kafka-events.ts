export const KAFKA_TOPICS = {
  VOICE_COMMAND_RECEIVED: 'voice.command.received',
  COMMAND_INTERPRETED: 'command.interpreted',
  COMMAND_CONFIRMED: 'command.confirmed',
  DOMAIN_EVENTS: 'domain.events',
  DEAD_LETTER: 'dlq.events',
} as const;

export type KafkaTopic = (typeof KAFKA_TOPICS)[keyof typeof KAFKA_TOPICS];

export const CONSUMER_GROUPS = {
  PIPELINE_WORKERS: 'bolkhata-pipeline-workers',
  ACTION_EXECUTORS: 'bolkhata-action-executors',
  NOTIFICATION_WORKERS: 'bolkhata-notification-workers',
  AUDIT_WORKERS: 'bolkhata-audit-workers',
} as const;

export interface KafkaEventEnvelope<TPayload = unknown> {
  readonly eventId: string;
  readonly eventType: string;
  readonly tenantId: string;
  readonly requestId: string;
  readonly occurredAt: string;
  readonly payload: TPayload;
}
