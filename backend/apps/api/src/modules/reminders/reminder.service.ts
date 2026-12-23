import mongoose from 'mongoose';
import { logger } from '../../config/logger.js';
import { CustomerService } from '../customers/customer.service.js';
import { normalizePhone } from '../tenant/tenant.service.js';
import { ReminderModel, type IReminder, type ReminderStatus } from './reminder.model.js';

export interface ReminderRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly customerPhone: string;
  readonly message: string;
  readonly amount?: number;
  readonly status: ReminderStatus;
  readonly createdAt: Date;
}

export interface SendReminderInput {
  readonly customerId: string;
  readonly message: string;
  readonly amount?: number;
}

export type OnReminderSentCallback = (reminder: ReminderRecord) => void | Promise<void>;

export class ReminderError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'ReminderError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function toRecord(doc: IReminder & { _id: { toString(): string } }): ReminderRecord {
  return {
    id: doc._id.toString(),
    tenantId: doc.tenantId,
    customerId: doc.customerId,
    customerName: doc.customerName,
    customerPhone: doc.customerPhone,
    message: doc.message,
    ...(doc.amount !== undefined ? { amount: doc.amount } : {}),
    status: doc.status,
    createdAt: doc.createdAt,
  };
}

export class ReminderService {
  constructor(
    private readonly customerService: CustomerService = new CustomerService(),
    private readonly onReminderSent?: OnReminderSentCallback,
  ) {}

  async sendReminder(input: SendReminderInput): Promise<ReminderRecord> {
    const message = input.message.trim();
    if (message.length === 0 || message.length > 500) {
      throw new ReminderError(
        'INVALID_REMINDER_MESSAGE',
        'Reminder message must be between 1 and 500 characters',
        400,
      );
    }

    if (input.amount !== undefined && (!Number.isFinite(input.amount) || input.amount < 0)) {
      throw new ReminderError(
        'INVALID_REMINDER_AMOUNT',
        'Reminder amount must be a non-negative finite number',
        400,
      );
    }

    const customer = await this.customerService.getCustomerById(input.customerId);
    if (!customer) {
      throw new ReminderError('CUSTOMER_NOT_FOUND', 'Customer not found', 404);
    }

    const doc = await ReminderModel.create({
      customerId: customer.id,
      customerName: customer.name,
      customerPhone: customer.phone,
      message,
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
      status: 'sent',
    });

    const record = toRecord(doc);

    if (this.onReminderSent) {
      try {
        await this.onReminderSent(record);
      } catch (err) {
        logger.warn({ err, reminderId: record.id }, 'onReminderSent callback failed');
      }
    }

    return record;
  }

  async listTenantReminders(customerId?: string): Promise<ReminderRecord[]> {
    const filter = customerId?.trim() ? { customerId: customerId.trim() } : {};
    const docs = await ReminderModel.find(filter).sort({ createdAt: -1 }).lean();
    return docs.map(toRecord);
  }

  /**
   * Cross-tenant lookup strictly for authenticated customer-role portal queries
   * using the verified JWT phone number.
   */
  async listCustomerReminders(rawPhone: string): Promise<ReminderRecord[]> {
    const phone = normalizePhone(rawPhone);
    const docs = await ReminderModel.find({ customerPhone: phone })
      .setOptions({ bypassTenant: true })
      .sort({ createdAt: -1 })
      .lean();
    return docs.map(toRecord);
  }

  /**
   * Marks a reminder as read strictly if it belongs to the verified JWT phone.
   */
  async markAsRead(reminderId: string, rawPhone: string): Promise<ReminderRecord> {
    if (!mongoose.Types.ObjectId.isValid(reminderId)) {
      throw new ReminderError('REMINDER_NOT_FOUND', 'Reminder not found', 404);
    }

    const phone = normalizePhone(rawPhone);
    const doc = await ReminderModel.findOneAndUpdate(
      { _id: reminderId, customerPhone: phone },
      { $set: { status: 'read' } },
      { new: true },
    )
      .setOptions({ bypassTenant: true })
      .lean();

    if (!doc) {
      throw new ReminderError('REMINDER_NOT_FOUND', 'Reminder not found', 404);
    }

    return toRecord(doc);
  }
}
