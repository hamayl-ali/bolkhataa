import { randomUUID } from 'node:crypto';
import mongoose, { Schema, type Document, type Model } from 'mongoose';
import { tenantPlugin } from '../../core/tenantPlugin.js';

export type AuditActorRole = 'owner' | 'customer' | 'system';

export interface AuditLogAttrs {
  readonly tenantId?: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly requestId: string;
  readonly actorRole: AuditActorRole;
  readonly summary: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: Date;
}

export interface AuditLogDocument extends Document, AuditLogAttrs {
  readonly tenantId: string;
}

const auditLogSchema = new Schema<AuditLogDocument>(
  {
    eventId: {
      type: String,
      required: true,
      immutable: true,
      default: () => randomUUID(),
    },
    eventType: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
      immutable: true,
      index: true,
    },
    requestId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
      immutable: true,
      index: true,
    },
    actorRole: {
      type: String,
      enum: ['owner', 'customer', 'system'],
      required: true,
      immutable: true,
    },
    summary: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
      immutable: true,
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: () => ({}),
      immutable: true,
    },
    createdAt: {
      type: Date,
      required: true,
      default: () => new Date(),
      immutable: true,
      index: true,
    },
  },
  {
    timestamps: false,
    versionKey: false,
  },
);

auditLogSchema.plugin(tenantPlugin);
auditLogSchema.index({ tenantId: 1, eventId: 1 }, { unique: true });
auditLogSchema.index({ tenantId: 1, createdAt: -1 });

export const AuditLogModel: Model<AuditLogDocument> =
  (mongoose.models.AuditLog as Model<AuditLogDocument> | undefined) ??
  mongoose.model<AuditLogDocument>('AuditLog', auditLogSchema);
