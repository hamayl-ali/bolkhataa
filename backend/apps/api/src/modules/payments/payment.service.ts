import mongoose, { type PipelineStage } from 'mongoose';
import { InvoiceModel } from '../invoices/invoice.model.js';
import {
  computeInvoiceStatus,
  roundMoney,
  toInvoiceRecord,
  type InvoiceRecord,
} from '../invoices/invoice.service.js';
import { normalizePhone, TenantError } from '../tenant/tenant.service.js';
import { PaymentModel, type IPayment, type PaymentMethod } from './payment.model.js';

export class PaymentError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface RecordPaymentInput {
  readonly invoiceId?: string;
  readonly customerId?: string;
  readonly amount: number;
  readonly method?: PaymentMethod;
  readonly recordedAt?: Date;
}

export interface PaymentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly customerPhone: string;
  readonly amount: number;
  readonly method: PaymentMethod;
  readonly recordedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CustomerPortalPaymentRecord extends PaymentRecord {
  readonly businessName: string;
}

export interface RecordPaymentResult {
  readonly payment: PaymentRecord;
  readonly invoice: InvoiceRecord;
}

export interface ListPaymentsFilters {
  readonly customerId?: string;
  readonly invoiceId?: string;
  readonly method?: PaymentMethod;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListPaymentsResult {
  readonly items: readonly PaymentRecord[];
  readonly limit: number;
  readonly offset: number;
}

function parseObjectId(id: string, fieldName: string): mongoose.Types.ObjectId {
  if (!mongoose.isValidObjectId(id)) {
    throw new PaymentError('INVALID_ID', `Invalid ${fieldName}`, 400);
  }
  return new mongoose.Types.ObjectId(id);
}

function normalizeCustomerPhone(raw: string): string {
  try {
    return normalizePhone(raw);
  } catch (err) {
    if (err instanceof TenantError) {
      throw new PaymentError(err.code, err.message, err.statusCode);
    }
    throw err;
  }
}

function toPaymentRecord(doc: IPayment & { _id: { toString(): string } }): PaymentRecord {
  return {
    id: doc._id.toString(),
    tenantId: doc.tenantId,
    invoiceId: doc.invoiceId.toString(),
    invoiceNumber: doc.invoiceNumber,
    customerId: doc.customerId.toString(),
    customerName: doc.customerName,
    customerPhone: doc.customerPhone,
    amount: doc.amount,
    method: doc.method,
    recordedAt: doc.recordedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

interface PortalAggregatedPaymentDoc extends IPayment {
  _id: mongoose.Types.ObjectId;
  businessName?: string;
}

export class PaymentService {
  constructor(
    private readonly onPaymentRecorded?: () => Promise<void>,
  ) {}

  /**
   * Records a payment against a specific `invoiceId` or the latest open invoice
   * for `customerId`, and automatically updates the invoice's `paidAmount` and
   * `status` (`unpaid` -> `partly_paid` -> `paid`).
   */
  async recordPayment(input: RecordPaymentInput): Promise<RecordPaymentResult> {
    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      throw new PaymentError('INVALID_AMOUNT', 'Payment amount must be greater than zero', 400);
    }

    if (!input.invoiceId && !input.customerId) {
      throw new PaymentError(
        'MISSING_TARGET',
        'Either invoiceId or customerId must be provided to record a payment',
        400,
      );
    }

    const invoice = input.invoiceId
      ? await InvoiceModel.findById(parseObjectId(input.invoiceId, 'invoiceId'))
      : await InvoiceModel.findOne({
          customerId: parseObjectId(input.customerId!, 'customerId'),
          status: { $in: ['unpaid', 'partly_paid'] },
        }).sort({ issuedAt: -1, _id: -1 });

    if (!invoice) {
      throw new PaymentError(
        input.invoiceId ? 'INVOICE_NOT_FOUND' : 'OPEN_INVOICE_NOT_FOUND',
        input.invoiceId
          ? 'Invoice not found'
          : 'No open invoice found for the specified customer',
        404,
      );
    }

    if (input.customerId && invoice.customerId.toString() !== input.customerId) {
      throw new PaymentError(
        'CUSTOMER_MISMATCH',
        'Specified customerId does not match the invoice customer',
        400,
      );
    }

    if (invoice.status === 'paid' || invoice.paidAmount >= invoice.total) {
      throw new PaymentError('INVOICE_ALREADY_PAID', 'Invoice is already fully paid', 409);
    }

    const amount = roundMoney(input.amount);
    const balanceDue = roundMoney(invoice.total - invoice.paidAmount);

    if (amount > balanceDue) {
      throw new PaymentError(
        'PAYMENT_EXCEEDS_BALANCE',
        `Payment cannot exceed the remaining balance of ${balanceDue}`,
        400,
      );
    }

    const nextPaidAmount = roundMoney(invoice.paidAmount + amount);
    const nextStatus = computeInvoiceStatus(invoice.total, nextPaidAmount);

    const payment = await PaymentModel.create({
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      customerId: invoice.customerId,
      customerName: invoice.customerName,
      customerPhone: invoice.customerPhone,
      amount,
      method: input.method ?? 'cash',
      recordedAt: input.recordedAt ?? new Date(),
    });

    invoice.paidAmount = nextPaidAmount;
    invoice.status = nextStatus;
    const savedInvoice = await invoice.save();

    await this.onPaymentRecorded?.();

    return {
      payment: toPaymentRecord(payment.toObject()),
      invoice: toInvoiceRecord(savedInvoice.toObject()),
    };
  }

  async listPayments(filters: ListPaymentsFilters = {}): Promise<ListPaymentsResult> {
    const limit = Math.min(Math.max(1, filters.limit ?? 50), 200);
    const offset = Math.max(0, filters.offset ?? 0);

    const query: Record<string, unknown> = {};
    if (filters.customerId) {
      query.customerId = parseObjectId(filters.customerId, 'customerId');
    }
    if (filters.invoiceId) {
      query.invoiceId = parseObjectId(filters.invoiceId, 'invoiceId');
    }
    if (filters.method) {
      query.method = filters.method;
    }

    const docs = await PaymentModel.find(query)
      .sort({ recordedAt: -1, _id: -1 })
      .skip(offset)
      .limit(limit)
      .lean();

    return {
      items: docs.map((doc) => toPaymentRecord(doc)),
      limit,
      offset,
    };
  }

  async listCustomerPortalPayments(
    customerPhone: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<CustomerPortalPaymentRecord[]> {
    const normalizedPhone = normalizeCustomerPhone(customerPhone);
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    const offset = Math.max(0, options.offset ?? 0);

    const pipeline: PipelineStage[] = [
      { $match: { customerPhone: normalizedPhone } },
      { $sort: { recordedAt: -1, _id: -1 } },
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

    const docs = await PaymentModel.aggregate<PortalAggregatedPaymentDoc>(pipeline, {
      bypassTenant: true,
    } as Record<string, unknown>);

    return docs.map((doc) => ({
      ...toPaymentRecord(doc),
      businessName: doc.businessName ?? '',
    }));
  }
}
