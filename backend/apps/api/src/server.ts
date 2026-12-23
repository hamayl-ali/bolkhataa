import path from 'node:path';
import dotenv from 'dotenv';
import http from 'node:http';

// Load workspace root .env first, then allow apps/api/.env overrides
dotenv.config({ path: path.resolve(process.cwd(), '../../.env') });
dotenv.config();
import { createApp } from './app.js';
import { loadEnv } from './config/env.js';
import { logger } from './config/logger.js';
import { connectDb, disconnectDb } from './core/db.js';
import { CacheService } from './core/redis.js';
import { sweepOrphanedAudio } from './modules/voice/audio.storage.js';
import { RealtimeHub } from './realtime/socket.js';

interface EphemeralMongo {
  stop(): Promise<boolean>;
}

async function resolveMongoUri(configuredUri: string): Promise<{
  uri: string;
  memoryServer?: EphemeralMongo;
}> {
  if (configuredUri !== 'memory') {
    return { uri: configuredUri };
  }
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  const memoryServer = await MongoMemoryServer.create();
  logger.info('Started in-memory MongoDB server for local zero-infra demo mode');
  return { uri: memoryServer.getUri(), memoryServer };
}

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const { uri, memoryServer } = await resolveMongoUri(env.MONGODB_URI);
  await connectDb(uri);

  const cacheService = new CacheService({
    redisUrl: env.REDIS_URL,
    enabled: env.MONGODB_URI !== 'memory',
  });
  const httpServer = http.createServer();
  const realtime = new RealtimeHub(httpServer, { corsOrigin: env.WEB_URL });
  const app = createApp(env, { cacheService, realtime });

  httpServer.on('request', app);

  // Audio retention policy: periodically sweep orphaned raw audio older than 15 minutes
  const audioDir = process.env.AUDIO_UPLOAD_DIR ?? './uploads/audio';
  const retentionMinutes = Number(process.env.AUDIO_RETENTION_MINUTES ?? 15);
  const sweepTimer = setInterval(() => {
    void sweepOrphanedAudio(audioDir, retentionMinutes).catch((err) => {
      logger.warn({ err }, 'Orphaned audio sweep failed');
    });
  }, 5 * 60 * 1000);
  sweepTimer.unref();

  httpServer.listen(env.API_PORT, () => {
    logger.info({ port: env.API_PORT, env: env.NODE_ENV }, 'BolKhata API & Socket.IO listening');
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'Shutting down BolKhata API');
    clearInterval(sweepTimer);
    await realtime.close();
    await cacheService.close();
    await disconnectDb();
    if (memoryServer) {
      await memoryServer.stop();
    }
    httpServer.close(() => process.exit(0));
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.fatal({ err }, 'Failed to start BolKhata API');
  process.exit(1);
});
