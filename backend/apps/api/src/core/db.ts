import mongoose from 'mongoose';
import { logger } from '../config/logger.js';

function sanitizeMongoUri(uri: string): string {
  return uri.replace(/\/\/([^:@/]+):([^@/]+)@/, '//***:***@');
}

export async function connectDb(uri?: string): Promise<typeof mongoose> {
  if (mongoose.connection.readyState === 1) {
    return mongoose;
  }

  const targetUri = uri ?? process.env.MONGODB_URI ?? 'mongodb://localhost:27017/bolkhata';
  await mongoose.connect(targetUri);
  logger.info({ uri: sanitizeMongoUri(targetUri) }, 'MongoDB connected');
  return mongoose;
}

export async function disconnectDb(): Promise<void> {
  if (mongoose.connection.readyState === 0) {
    return;
  }

  await mongoose.disconnect();
  logger.info('MongoDB disconnected');
}

export function isDbConnected(): boolean {
  return mongoose.connection.readyState === 1;
}
