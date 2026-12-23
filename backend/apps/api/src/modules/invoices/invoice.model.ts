import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';
import { tenantPlugin } from '../../core/tenantPlugin.js';

export const INVOICE_STATUSES = ['unpaid', 'partly_paid', 'paid'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface IInvoiceItem {
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface IInvoice {
  tenantId: string;
  invoiceNumber: string;
  customerId: mongoose.Types.ObjectId;
  customerName: string;
  customerPhone: string;
  items: IInvoiceItem[];
  subtotal: number;
  discount: number;
  total: number;
  paidAmount: number;
  status: InvoiceStatus;
  notes?: string;
  issuedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type InvoiceDocument = HydratedDocument<IInvoice>;

const invoiceItemSchema = new Schema<IInvoiceItem>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    quantity: {
      type: Number,
      required: true,
      min: 0.0001,
    },
    unitPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    lineTotal: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false },
);

const invoiceSchema = new Schema<IInvoice>(
  {
    invoiceNumber: {
      type: String,
      required: true,
      trim: true,
    },
    customerId: {
      type: Schema.Types.ObjectId,
      ref: 'Customer',
      required: true,
      index: true,
    },
    customerName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    customerPhone: {
      type: String,
      required: true,
      trim: true,
    },
    items: {
      type: [invoiceItemSchema],
      required: true,
      validate: {
        validator: (val: IInvoiceItem[]) => Array.isArray(val) && val.length > 0,
        message: 'Invoice must have at least one line item',
      },
    },
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
    discount: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    total: {
      type: Number,
      required: true,
      min: 0,
    },
    paidAmount: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: INVOICE_STATUSES,
      required: true,
      default: 'unpaid',
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 500,
    },
    issuedAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
  },
  {
    timestamps: true,
  },
);

invoiceSchema.plugin(tenantPlugin);

invoiceSchema.index({ tenantId: 1, invoiceNumber: 1 }, { unique: true });
invoiceSchema.index({ tenantId: 1, status: 1, issuedAt: -1 });
invoiceSchema.index({ tenantId: 1, customerId: 1, issuedAt: -1 });
invoiceSchema.index({ customerPhone: 1, issuedAt: -1 });

export const InvoiceModel: Model<IInvoice> =
  (mongoose.models.Invoice as Model<IInvoice> | undefined) ??
  mongoose.model<IInvoice>('Invoice', invoiceSchema);
