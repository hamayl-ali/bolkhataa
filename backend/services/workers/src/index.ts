import 'dotenv/config';
import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import pino from 'pino';
import { createKafkaClient, ensureKafkaTopics } from './config/kafka.js';
import {
  InMemoryIdempotencyStore,
  MongoIdempotencyStore,
  type IdempotencyStore,
} from './core/idempotency.js';
import {
  GroqWhisperSttAdapter,
  LocalMmsSttAdapter,
  MockSttAdapter,
  RoutingSttAdapter,
  type SttAdapter,
} from './ai/stt.adapter.js';
import {
  GroqLlmTranslateAdapter,
  LocalNllbTranslateAdapter,
  MockTranslateAdapter,
  type TranslateAdapter,
} from './ai/translate.adapter.js';
import {
  GroqLlmNluAdapter,
  MockNluAdapter,
  OllamaLlmNluAdapter,
  type NluAdapter,
} from './ai/nlu.adapter.js';
import { VoiceAiPipeline } from './ai/pipeline.js';
import { startPipelineWorker } from './workers/pipeline.worker.js';
import { startExecutorWorker, type ActionExecutorFn } from './workers/executor.worker.js';
import { startNotificationWorker } from './workers/notification.worker.js';
import {
  InMemoryAuditStore,
  MongoAuditStore,
  startAuditWorker,
  type AuditStore,
} from './workers/audit.worker.js';

export function buildPipelineFromEnv(): VoiceAiPipeline {
  const aiMode = (process.env.AI_MODE ?? 'mock').toLowerCase();
  const groqApiKey = process.env.GROQ_API_KEY;
  const localAiUrl = process.env.LOCAL_AI_URL;
  const ollamaUrl = process.env.OLLAMA_URL;

  if (aiMode === 'mock') {
    return new VoiceAiPipeline({
      stt: new MockSttAdapter(),
      translate: new MockTranslateAdapter(),
      nlu: new MockNluAdapter(),
    });
  }

  const mmsStt = new LocalMmsSttAdapter({ baseUrl: localAiUrl });
  const stt: SttAdapter = groqApiKey
    ? new RoutingSttAdapter(new GroqWhisperSttAdapter({ apiKey: groqApiKey }), mmsStt)
    : mmsStt;

  const translate: TranslateAdapter = groqApiKey
    ? new GroqLlmTranslateAdapter({ apiKey: groqApiKey })
    : new LocalNllbTranslateAdapter({ baseUrl: localAiUrl });

  const nlu: NluAdapter = groqApiKey
    ? new GroqLlmNluAdapter({ apiKey: groqApiKey })
    : ollamaUrl
      ? new OllamaLlmNluAdapter({ baseUrl: ollamaUrl })
      : new MockNluAdapter();

  return new VoiceAiPipeline({ stt, translate, nlu });
}

const defaultActionExecutor: ActionExecutorFn = async ({ action, tenantId, commandId }) => {
  const eventTypeMap: Record<typeof action.type, string> = {
    CREATE_INVOICE: 'invoice.created',
    RECORD_PAYMENT: 'payment.recorded',
    APPLY_DISCOUNT: 'invoice.updated',
    UPSERT_STOCK: 'stock.updated',
    ADD_CUSTOMER: 'customer.created',
    SEND_REMINDER: 'reminder.sent',
    QUERY_SALES_SUMMARY: 'query.executed',
    QUERY_PENDING_DUES: 'query.executed',
    QUERY_BEST_CUSTOMER: 'query.executed',
    QUERY_STOCK_STATUS: 'query.executed',
  };

  return {
    domainEventType: eventTypeMap[action.type],
    data: {
      tenantId,
      commandId,
      action,
    },
  };
};

async function main(): Promise<void> {
  const logger = pino({
    name: 'bolkhata-workers',
    level: process.env.LOG_LEVEL ?? 'info',
  });

  const brokers = (process.env.KAFKA_BROKERS ?? 'localhost:9092')
    .split(',')
    .map((b) => b.trim())
    .filter(Boolean);

  const mongoUri = process.env.MONGODB_URI;
  const redisUrl = process.env.REDIS_URL;

  let idempotency: IdempotencyStore = new InMemoryIdempotencyStore();
  let auditStore: AuditStore = new InMemoryAuditStore();

  if (mongoUri) {
    await mongoose.connect(mongoUri);
    idempotency = new MongoIdempotencyStore();
    auditStore = new MongoAuditStore();
    logger.info('Connected to MongoDB for idempotency and audit stores');
  }

  let redis: Redis | null = null;
  if (redisUrl) {
    redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
    });
    try {
      await redis.connect();
      logger.info('Connected to Redis for dashboard cache invalidation');
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Redis unavailable at startup; continuing with graceful degradation',
      );
      redis.disconnect();
      redis = null;
    }
  }

  const kafka = createKafkaClient({ brokers });
  await ensureKafkaTopics(kafka);

  const producer = kafka.producer();
  await producer.connect();

  const pipeline = buildPipelineFromEnv();

  const workers = await Promise.all([
    startPipelineWorker(kafka, { pipeline, producer, idempotency, logger }),
    startExecutorWorker(kafka, {
      executeAction: defaultActionExecutor,
      producer,
      idempotency,
      logger,
    }),
    startNotificationWorker(kafka, {
      redis,
      notify: async (notification) => {
        logger.info(
          {
            requestId: notification.requestId,
            tenantId: notification.tenantId,
            eventType: notification.eventType,
            room: `tenant:${notification.tenantId}`,
          },
          'Realtime notification ready for tenant room',
        );
      },
      producer,
      idempotency,
      logger,
    }),
    startAuditWorker(kafka, { auditStore, producer, idempotency, logger }),
  ]);

  logger.info('All 4 BolKhata Kafka consumer groups are running');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down BolKhata workers gracefully');

    await Promise.allSettled(workers.map((w) => w.stop()));
    await producer.disconnect().catch(() => undefined);
    if (redis) {
      await redis.quit().catch(() => undefined);
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect().catch(() => undefined);
    }
    logger.info('BolKhata workers stopped cleanly');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js'));

if (isDirectEntry) {
  main().catch((err) => {
    console.error('Fatal error starting BolKhata workers:', err);
    process.exit(1);
  });
}
