import { randomUUID } from 'node:crypto';
import mongoose, { Schema, type Document, type Model } from 'mongoose';
import {
  LANGUAGE_CODES,
  type InterpretedCommand,
  type LanguageCode,
} from '@bolkhata/shared';
import { tenantPlugin } from '../../core/tenantPlugin.js';

export const PENDING_ACTION_STATUSES = [
  'listening',
  'understanding',
  'ready_to_confirm',
  'needs_clarification',
  'unsupported',
  'confirmed',
  'executed',
  'cancelled',
  'expired',
  'failed',
] as const;

export type PendingActionStatus = (typeof PENDING_ACTION_STATUSES)[number];

export const CONFIRMATION_WINDOW_MS = 5 * 60 * 1000;

export interface DisambiguationCandidate {
  readonly customerId: string;
  readonly name: string;
  readonly phone?: string;
}

export interface PendingActionAttrs {
  readonly tenantId?: string;
  readonly commandId: string;
  readonly requestId: string;
  language: LanguageCode;
  transcript: string;
  englishText: string;
  didYouMean?: string;
  confidence: number;
  status: PendingActionStatus;
  interpretedCommand?: InterpretedCommand;
  disambiguationCandidates?: DisambiguationCandidate[];
  executionResult?: unknown;
  errorMessage?: string;
  expiresAt: Date;
}

export interface PendingActionDocument extends Document, PendingActionAttrs {
  readonly tenantId: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const disambiguationCandidateSchema = new Schema<DisambiguationCandidate>(
  {
    customerId: { type: String, required: true },
    name: { type: String, required: true },
    phone: { type: String },
  },
  { _id: false },
);

const pendingActionSchema = new Schema<PendingActionDocument>(
  {
    commandId: {
      type: String,
      required: true,
      immutable: true,
      default: () => randomUUID(),
    },
    requestId: {
      type: String,
      required: true,
      index: true,
    },
    language: {
      type: String,
      enum: LANGUAGE_CODES,
      required: true,
    },
    transcript: {
      type: String,
      default: '',
    },
    englishText: {
      type: String,
      default: '',
    },
    didYouMean: {
      type: String,
    },
    confidence: {
      type: Number,
      min: 0,
      max: 1,
      default: 0,
    },
    status: {
      type: String,
      enum: PENDING_ACTION_STATUSES,
      required: true,
      default: 'listening',
      index: true,
    },
    interpretedCommand: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    disambiguationCandidates: {
      type: [disambiguationCandidateSchema],
      default: undefined,
    },
    executionResult: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    errorMessage: {
      type: String,
      default: undefined,
    },
    expiresAt: {
      type: Date,
      required: true,
      default: () => new Date(Date.now() + CONFIRMATION_WINDOW_MS),
      index: true,
    },
  },
  {
    timestamps: true,
  },
);

pendingActionSchema.plugin(tenantPlugin);
pendingActionSchema.index({ tenantId: 1, commandId: 1 }, { unique: true });
pendingActionSchema.index({ tenantId: 1, createdAt: -1 });

export const PendingActionModel: Model<PendingActionDocument> =
  (mongoose.models.PendingAction as Model<PendingActionDocument> | undefined) ??
  mongoose.model<PendingActionDocument>('PendingAction', pendingActionSchema);
