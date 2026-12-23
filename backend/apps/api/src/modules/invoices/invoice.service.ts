import mongoose, { type PipelineStage } from 'mongoose';
import { requireTenantId } from '../../core/tenantContext.js';
import { normalizePhone, TenantError } from '../tenant/tenant.service.js';
import { nextInvoiceNumber } from './invoice-counter.model.js';
import {
  InvoiceModel,
  type IInvoice,
  type IInvoiceItem,
  type InvoiceStatus,
} from './invoice.model.js';

export class InvoiceError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'InvoiceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface CreateInvoiceItemInput {
  readonly name: string;
  readonly quantity: number;
  readonly unitPrice: number;
}

export interface CreateInvoiceInput {
  readonly customerId: string;
  readonly customerName: string;
  readonly customerPhone: string;
  readonly items: readonly CreateInvoiceItemInput[];
  readonly discount?: number;
  readonly notes?: string;
  readonly issuedAt?: Date;
}

export interface InvoiceRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly invoiceNumber: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly customerPhone: string;
  readonly items: readonly IInvoiceItem[];
  readonly subtotal: number;
  readonly discount: number;
  readonly total: number;
  readonly paidAmount: number;
  readonly balanceDue: number;
  readonly status: InvoiceStatus;
  readonly notes?: string;
  readonly issuedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface InvoiceWithCustomerRecord extends InvoiceRecord {
  readonly customer: {
    readonly id: string;
    readonly name: string;
    readonly phone: string;
  };
}

export interface CustomerPortalInvoiceRecord extends InvoiceRecord {
  readonly businessName: string;
}

export interface ListInvoicesFilters {
  readonly status?: InvoiceStatus;
  readonly customerId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListInvoicesResult {
  readonly items: readonly InvoiceWithCustomerRecord[];
  readonly limit: number;
  readonly offset: number;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function computeInvoiceTotals(
  rawItems: readonly CreateInvoiceItemInput[],
  discount = 0,
): {
  readonly items: IInvoiceItem[];
  readonly subtotal: number;
  readonly discount: number;
  readonly total: number;
} {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new InvoiceError('EMPTY_ITEMS', 'Invoice must include at least one item', 400);
  }

  const items: IInvoiceItem[] = rawItems.map((item) => {
    const name = item.name.trim();
    if (!name) {
      throw new InvoiceError('INVALID_ITEM', 'Line item name is required', 400);
    }
    if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
      throw new InvoiceError('INVALID_ITEM', 'Line item quantity must be greater than zero', 400);
    }
    if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
      throw new InvoiceError('INVALID_ITEM', 'Line item unitPrice cannot be negative', 400);
    }
    const lineTotal = roundMoney(item.quantity * item.unitPrice);
    return {
      name,
      quantity: item.quantity,
      unitPrice: roundMoney(item.unitPrice),
      lineTotal,
    };
  });

  const subtotal = roundMoney(items.reduce((acc, item) => acc + item.lineTotal, 0));

  if (!Number.isFinite(discount) || discount < 0) {
    throw new InvoiceError('INVALID_DISCOUNT', 'Discount must be a non-negative number', 400);
  }

  const clampedDiscount = roundMoney(Math.min(discount, subtotal));
  const total = roundMoney(Math.max(0, subtotal - clampedDiscount));

  return {
    items,
    subtotal,
    discount: clampedDiscount,
    total,
  };
}

export function computeInvoiceStatus(total: number, paidAmount: number): InvoiceStatus {
  const normalizedTotal = roundMoney(Math.max(0, total));
  const normalizedPaid = roundMoney(Math.max(0, paidAmount));

  if (normalizedTotal === 0 || normalizedPaid >= normalizedTotal) {
    return 'paid';
  }
  if (normalizedPaid > 0) {
    return 'partly_paid';
  }
  return 'unpaid';
}

function parseObjectId(id: string, fieldName: string): mongoose.Types.ObjectId {
  if (!mongoose.isValidObjectId(id)) {
    throw new InvoiceError('INVALID_ID', `Invalid ${fieldName}`, 400);
  }
  return new mongoose.Types.ObjectId(id);
}

function normalizeCustomerPhone(raw: string): string {
  try {
    return normalizePhone(raw);
  } catch (err) {
    if (err instanceof TenantError) {
      throw new InvoiceError(err.code, err.message, err.statusCode);
    }
    throw err;
  }
}

export function toInvoiceRecord(
  doc: IInvoice & { _id: { toString(): string } },
): InvoiceRecord {
  const balanceDue = roundMoney(Math.max(0, doc.total - doc.paidAmount));
  return {
    id: doc._id.toString(),
    tenantId: doc.tenantId,
    invoiceNumber: doc.invoiceNumber,
    customerId: doc.customerId.toString(),
    customerName: doc.customerName,
    customerPhone: doc.customerPhone,
    items: doc.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
    })),
    subtotal: doc.subtotal,
    discount: doc.discount,
    total: doc.total,
    paidAmount: doc.paidAmount,
    balanceDue,
    status: doc.status,
    ...(doc.notes !== undefined ? { notes: doc.notes } : {}),
    issuedAt: doc.issuedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

interface AggregatedInvoiceDoc extends IInvoice {
  _id: mongoose.Types.ObjectId;
  customerDoc?: { _id: mongoose.Types.ObjectId; name?: string; phone?: string }[];
}

interface PortalAggregatedInvoiceDoc extends IInvoice {
  _id: mongoose.Types.ObjectId;
  businessName?: string;
}

export class InvoiceService {
  async createInvoice(input: CreateInvoiceInput): Promise<InvoiceRecord> {
    const tenantId = requireTenantId();
    const customerObjectId = parseObjectId(input.customerId, 'customerId');
    const customerName = input.customerName.trim();
    if (!customerName) {
      throw new InvoiceError('INVALID_CUSTOMER_NAME', 'Customer name is required', 400);
    }

    const customerPhone = normalizeCustomerPhone(input.customerPhone);
    const { items, subtotal, discount, total } = computeInvoiceTotals(
      input.items,
      input.discount ?? 0,
    );

    const invoiceNumber = await nextInvoiceNumber(tenantId);
    const status: InvoiceStatus = total === 0 ? 'paid' : 'unpaid';

    const created = await InvoiceModel.create({
      invoiceNumber,
      customerId: customerObjectId,
      customerName,
      customerPhone,
      items,
      subtotal,
      discount,
      total,
      paidAmount: 0,
      status,
      ...(input.notes !== undefined && input.notes.trim().length > 0
        ? { notes: input.notes.trim() }
        : {}),
      issuedAt: input.issuedAt ?? new Date(),
    });

    return toInvoiceRecord(created.toObject());
  }

  /**
   * Lists tenant-scoped invoices using a single MongoDB aggregation pipeline
   * with `$lookup` to `customers` (no N+1 queries). `tenantPlugin` automatically
   * prepends `{ $match: { tenantId } }`.
   */
  async listInvoices(filters: ListInvoicesFilters = {}): Promise<ListInvoicesResult> {
    const limit = Math.min(Math.max(1, filters.limit ?? 50), 200);
    const offset = Math.max(0, filters.offset ?? 0);

    const matchStage: Record<string, unknown> = {};
    if (filters.status) {
      matchStage.status = filters.status;
    }
    if (filters.customerId) {
      matchStage.customerId = parseObjectId(filters.customerId, 'customerId');
    }

    const pipeline: PipelineStage[] = [];
    if (Object.keys(matchStage).length > 0) {
      pipeline.push({ $match: matchStage });
    }

    pipeline.push(
      { $sort: { issuedAt: -1, _id: -1 } },
      { $skip: offset },
      { $limit: limit },
      {
        $lookup: {
          from: 'customers',
          let: { cid: '$customerId', tid: '$tenantId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$_id', '$$cid'] },
                    { $eq: ['$tenantId', '$$tid'] },
                  ],
                },
              },
            },
            { $project: { name: 1, phone: 1 } },
          ],
          as: 'customerDoc',
        },
      },
    );

    const docs = await InvoiceModel.aggregate<AggregatedInvoiceDoc>(pipeline);

    const items: InvoiceWithCustomerRecord[] = docs.map((doc) => {
      const base = toInvoiceRecord(doc);
      const joined = doc.customerDoc?.[0];
      return {
        ...base,
        customer: {
          id: base.customerId,
          name: joined?.name ?? base.customerName,
          phone: joined?.phone ?? base.customerPhone,
        },
      };
    });

    return { items, limit, offset };
  }

  async getInvoiceById(id: string): Promise<InvoiceRecord | null> {
    const objectId = parseObjectId(id, 'invoiceId');
    const doc = await InvoiceModel.findById(objectId).lean();
    return doc ? toInvoiceRecord(doc) : null;
  }

  async findLatestOpenInvoiceByCustomer(customerId: string): Promise<InvoiceRecord | null> {
    const customerObjectId = parseObjectId(customerId, 'customerId');
    const doc = await InvoiceModel.findOne({
      customerId: customerObjectId,
      status: { $in: ['unpaid', 'partly_paid'] },
    })
      .sort({ issuedAt: -1, _id: -1 })
      .lean();

    return doc ? toInvoiceRecord(doc) : null;
  }

  async applyDiscount(invoiceId: string, discountAmount: number): Promise<InvoiceRecord> {
    if (!Number.isFinite(discountAmount) || discountAmount <= 0) {
      throw new InvoiceError(
        'INVALID_DISCOUNT',
        'Discount amount must be a positive number',
        400,
      );
    }

    const objectId = parseObjectId(invoiceId, 'invoiceId');
    const invoice = await InvoiceModel.findById(objectId);
    if (!invoice) {
      throw new InvoiceError('INVOICE_NOT_FOUND', 'Invoice not found', 404);
    }

    const nextDiscount = roundMoney(Math.min(invoice.subtotal, invoice.discount + discountAmount));
    const nextTotal = roundMoney(Math.max(0, invoice.subtotal - nextDiscount));
    const nextStatus = computeInvoiceStatus(nextTotal, invoice.paidAmount);

    invoice.discount = nextDiscount;
    invoice.total = nextTotal;
    invoice.status = nextStatus;

    const saved = await invoice.save();
    return toInvoiceRecord(saved.toObject());
  }

  /**
   * Lists all invoices across shops for an authenticated customer, strictly
   * filtered by the verified JWT `customerPhone` and joined with `tenants`
   * to include each shop's `businessName`.
   */
  async listCustomerPortalInvoices(
    customerPhone: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<CustomerPortalInvoiceRecord[]> {
    const normalizedPhone = normalizeCustomerPhone(customerPhone);
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    const offset = Math.max(0, options.offset ?? 0);

    const pipeline: PipelineStage[] = [
      { $match: { customerPhone: normalizedPhone } },
      { $sort: { issuedAt: -1, _id: -1 } },
      { $skip: offset },
      { $limit: limit },
      {
        $addFields: {
          tenantObjectId: {
            $convert: {
              input: '$tenantId',
              to: 'objectId',
              onError: null,
              onNull: null,
            },
          },
        },
      },
      {
        $lookup: {
          from: 'tenants',
          localField: 'tenantObjectId',
          foreignField: '_id',
          as: 'tenantDoc',
        },
      },
      {
        $addFields: {
          businessName: {
            $ifNull: [{ $arrayElemAt: ['$tenantDoc.businessName', 0] }, ''],
          },
        },
      },
      {
        $project: {
          tenantObjectId: 0,
          tenantDoc: 0,
        },
      },
    ];

    const docs = await InvoiceModel.aggregate<PortalAggregatedInvoiceDoc>(pipeline, {
      bypassTenant: true,
    } as Record<string, unknown>);

    return docs.map((doc) => ({
      ...toInvoiceRecord(doc),
      businessName: doc.businessName ?? '',
    }));
  }
}
