import mongoose, { Schema, type Model } from 'mongoose';

export interface ProcessedEventRecord {
  readonly eventId: string;
  readonly consumerGroup: string;
  readonly tenantId: string;
  readonly topic?: string;
  readonly processedAt: Date;
}

export interface IdempotencyStore {
  hasProcessed(eventId: string, consumerGroup: string): Promise<boolean>;
  markProcessed(record: Omit<ProcessedEventRecord, 'processedAt'>): Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, ProcessedEventRecord>();

  private static makeKey(eventId: string, consumerGroup: string): string {
    return `${consumerGroup}::${eventId}`;
  }

  async hasProcessed(eventId: string, consumerGroup: string): Promise<boolean> {
    return this.records.has(InMemoryIdempotencyStore.makeKey(eventId, consumerGroup));
  }

  async markProcessed(record: Omit<ProcessedEventRecord, 'processedAt'>): Promise<void> {
    const key = InMemoryIdempotencyStore.makeKey(record.eventId, record.consumerGroup);
    if (!this.records.has(key)) {
      this.records.set(key, {
        ...record,
        processedAt: new Date(),
      });
    }
  }

  size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
  }
}

interface ProcessedEventDoc {
  eventId: string;
  consumerGroup: string;
  tenantId: string;
  topic?: string;
  processedAt: Date;
}

const ProcessedEventSchema = new Schema<ProcessedEventDoc>(
  {
    eventId: { type: String, required: true, trim: true },
    consumerGroup: { type: String, required: true, trim: true },
    tenantId: { type: String, required: true, trim: true, index: true },
    topic: { type: String, trim: true },
    processedAt: { type: Date, default: () => new Date(), required: true },
  },
  {
    collection: 'processed_events',
    versionKey: false,
  },
);

ProcessedEventSchema.index({ eventId: 1, consumerGroup: 1 }, { unique: true });

export function getProcessedEventModel(): Model<ProcessedEventDoc> {
  return (
    (mongoose.models.ProcessedEvent as Model<ProcessedEventDoc> | undefined) ??
    mongoose.model<ProcessedEventDoc>('ProcessedEvent', ProcessedEventSchema)
  );
}

export class MongoIdempotencyStore implements IdempotencyStore {
  private readonly model: Model<ProcessedEventDoc>;

  constructor(model: Model<ProcessedEventDoc> = getProcessedEventModel()) {
    this.model = model;
  }

  async hasProcessed(eventId: string, consumerGroup: string): Promise<boolean> {
    const existing = await this.model
      .findOne({ eventId, consumerGroup })
      .select({ _id: 1 })
      .lean()
      .exec();
    return existing !== null;
  }

  async markProcessed(record: Omit<ProcessedEventRecord, 'processedAt'>): Promise<void> {
    try {
      await this.model.create({
        eventId: record.eventId,
        consumerGroup: record.consumerGroup,
        tenantId: record.tenantId,
        topic: record.topic,
        processedAt: new Date(),
      });
    } catch (err: unknown) {
      const mongoErr = err as { code?: number };
      if (mongoErr.code === 11000) {
        return;
      }
      throw err;
    }
  }
}

export interface IdempotentRunContext {
  readonly eventId: string;
  readonly consumerGroup: string;
  readonly tenantId: string;
  readonly topic?: string;
}

export async function runIdempotently<T>(
  store: IdempotencyStore,
  ctx: IdempotentRunContext,
  handler: () => Promise<T>,
): Promise<{ skipped: true } | { skipped: false; result: T }> {
  const alreadyDone = await store.hasProcessed(ctx.eventId, ctx.consumerGroup);
  if (alreadyDone) {
    return { skipped: true };
  }

  const result = await handler();

  await store.markProcessed({
    eventId: ctx.eventId,
    consumerGroup: ctx.consumerGroup,
    tenantId: ctx.tenantId,
    topic: ctx.topic,
  });

  return { skipped: false, result };
}
