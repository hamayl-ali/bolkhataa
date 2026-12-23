import { randomUUID } from 'node:crypto';
import { maskPhoneNumbers, sanitizeLogPayload } from '../../config/logger.js';
import {
  AuditLogModel,
  type AuditActorRole,
  type AuditLogDocument,
} from './audit.model.js';

export interface CreateAuditLogInput {
  readonly eventId?: string;
  readonly eventType: string;
  readonly requestId: string;
  readonly actorRole: AuditActorRole;
  readonly summary: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ListAuditLogsOptions {
  readonly limit?: number;
  readonly eventType?: string;
  readonly requestId?: string;
}

export interface AuditLogRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly requestId: string;
  readonly actorRole: AuditActorRole;
  readonly summary: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
}

function toAuditLogRecord(doc: AuditLogDocument): AuditLogRecord {
  return {
    id: String(doc._id),
    tenantId: doc.tenantId,
    eventId: doc.eventId,
    eventType: doc.eventType,
    requestId: doc.requestId,
    actorRole: doc.actorRole,
    summary: doc.summary,
    metadata: (doc.metadata ?? {}) as Record<string, unknown>,
    createdAt: doc.createdAt.toISOString(),
  };
}

export class AuditService {
  async record(input: CreateAuditLogInput): Promise<AuditLogRecord> {
    const sanitizedMetadata = sanitizeLogPayload(input.metadata ?? {}) as Record<
      string,
      unknown
    >;

    const doc = await AuditLogModel.create({
      eventId: input.eventId ?? randomUUID(),
      eventType: input.eventType,
      requestId: input.requestId,
      actorRole: input.actorRole,
      summary: maskPhoneNumbers(input.summary),
      metadata: sanitizedMetadata,
      createdAt: new Date(),
    });

    return toAuditLogRecord(doc);
  }

  async list(options: ListAuditLogsOptions = {}): Promise<AuditLogRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const filter: Record<string, unknown> = {};

    if (options.eventType) {
      filter.eventType = options.eventType;
    }
    if (options.requestId) {
      filter.requestId = options.requestId;
    }

    const docs = await AuditLogModel.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .exec();

    return docs.map(toAuditLogRecord);
  }
}
