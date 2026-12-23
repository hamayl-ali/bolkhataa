import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';
import { requireTenantId } from '../../core/tenantContext.js';
import { tenantPlugin } from '../../core/tenantPlugin.js';

export interface IInvoiceCounter {
  tenantId: string;
  seq: number;
}

export type InvoiceCounterDocument = HydratedDocument<IInvoiceCounter>;

const invoiceCounterSchema = new Schema<IInvoiceCounter>(
  {
    tenantId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      immutable: true,
    },
    seq: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: false,
  },
);

invoiceCounterSchema.plugin(tenantPlugin);

export const InvoiceCounterModel: Model<IInvoiceCounter> =
  (mongoose.models.InvoiceCounter as Model<IInvoiceCounter> | undefined) ??
  mongoose.model<IInvoiceCounter>('InvoiceCounter', invoiceCounterSchema);

export function formatInvoiceNumber(seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`Invalid invoice sequence number: ${seq}`);
  }
  return `INV-${String(seq).padStart(4, '0')}`;
}

/**
 * Atomically increments and returns the next tenant-scoped invoice number
 * (e.g. `INV-0001`, `INV-0002`, ...) using MongoDB upsert + `$inc`.
 */
export async function nextInvoiceNumber(tenantId?: string): Promise<string> {
  const activeTenantId = tenantId ?? requireTenantId();
  const counter = await InvoiceCounterModel.findOneAndUpdate(
    { tenantId: activeTenantId },
    { $inc: { seq: 1 } },
    { upsert: true, new: true },
  ).lean();

  if (!counter) {
    throw new Error('Failed to generate next invoice number');
  }

  return formatInvoiceNumber(counter.seq);
}
