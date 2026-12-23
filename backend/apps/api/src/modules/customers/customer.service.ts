import mongoose from 'mongoose';
import { TenantModel } from '../tenant/tenant.model.js';
import { normalizePhone } from '../tenant/tenant.service.js';
import { CustomerModel, type ICustomer } from './customer.model.js';

export interface CustomerRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly phone: string;
  readonly notes?: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CustomerPortalRecord {
  readonly customerId: string;
  readonly tenantId: string;
  readonly businessName: string;
  readonly businessPhone?: string;
  readonly customerName: string;
  readonly phone: string;
  readonly createdAt: Date;
}

export type ResolveCustomerResult =
  | { readonly status: 'exact'; readonly customer: CustomerRecord }
  | { readonly status: 'ambiguous'; readonly candidates: readonly CustomerRecord[] }
  | { readonly status: 'not_found'; readonly candidates: readonly [] };

export interface CreateCustomerInput {
  readonly name: string;
  readonly phone: string;
  readonly notes?: string;
}

export class CustomerError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'CustomerError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

function toRecord(doc: ICustomer & { _id: { toString(): string } }): CustomerRecord {
  return {
    id: doc._id.toString(),
    tenantId: doc.tenantId,
    name: doc.name,
    phone: doc.phone,
    ...(doc.notes !== undefined && doc.notes !== '' ? { notes: doc.notes } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export class CustomerService {
  async createCustomer(input: CreateCustomerInput): Promise<CustomerRecord> {
    const name = input.name.trim();
    if (name.length === 0 || name.length > 120) {
      throw new CustomerError(
        'INVALID_CUSTOMER_NAME',
        'Customer name must be between 1 and 120 characters',
        400,
      );
    }

    const phone = normalizePhone(input.phone);
    const notes = input.notes?.trim();
    if (notes !== undefined && notes.length > 500) {
      throw new CustomerError(
        'INVALID_CUSTOMER_NOTES',
        'Customer notes must be 500 characters or fewer',
        400,
      );
    }

    try {
      const doc = await CustomerModel.create({
        name,
        phone,
        ...(notes ? { notes } : {}),
      });
      return toRecord(doc);
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new CustomerError(
          'CUSTOMER_ALREADY_EXISTS',
          'A customer with this phone number already exists in your business',
          409,
        );
      }
      throw err;
    }
  }

  async listCustomers(search?: string): Promise<CustomerRecord[]> {
    const trimmed = search?.trim();
    const filter = trimmed
      ? {
          $or: [
            { name: { $regex: escapeRegex(trimmed), $options: 'i' } },
            { phone: { $regex: escapeRegex(trimmed), $options: 'i' } },
          ],
        }
      : {};

    const docs = await CustomerModel.find(filter).sort({ name: 1, createdAt: -1 }).lean();
    return docs.map(toRecord);
  }

  async getCustomerById(id: string): Promise<CustomerRecord | null> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return null;
    }

    const doc = await CustomerModel.findOne({ _id: id }).lean();
    return doc ? toRecord(doc) : null;
  }

  async resolveByName(name: string): Promise<ResolveCustomerResult> {
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      return { status: 'not_found', candidates: [] };
    }

    const docs = await CustomerModel.find({
      name: { $regex: escapeRegex(trimmed), $options: 'i' },
    })
      .sort({ name: 1, createdAt: -1 })
      .lean();

    if (docs.length === 0) {
      return { status: 'not_found', candidates: [] };
    }

    const records = docs.map(toRecord);
    if (records.length === 1) {
      return { status: 'exact', customer: records[0]! };
    }

    return { status: 'ambiguous', candidates: records };
  }

  /**
   * Cross-tenant lookup strictly for authenticated customer-role portal queries
   * to list which businesses have a customer record for the verified JWT phone.
   */
  async findCustomerRecordsByPhone(rawPhone: string): Promise<CustomerPortalRecord[]> {
    const phone = normalizePhone(rawPhone);
    const docs = await CustomerModel.find({ phone })
      .setOptions({ bypassTenant: true })
      .sort({ createdAt: -1 })
      .lean();

    if (docs.length === 0) {
      return [];
    }

    const validTenantObjectIds = [...new Set(docs.map((d) => d.tenantId))].filter((id) =>
      mongoose.Types.ObjectId.isValid(id),
    );

    const tenantMap = new Map<string, { businessName: string; phone: string }>();
    if (validTenantObjectIds.length > 0) {
      const tenants = await TenantModel.find({ _id: { $in: validTenantObjectIds } }).lean();
      for (const tenant of tenants) {
        tenantMap.set(tenant._id.toString(), {
          businessName: tenant.businessName,
          phone: tenant.phone,
        });
      }
    }

    return docs.map((doc) => {
      const tenant = tenantMap.get(doc.tenantId);
      return {
        customerId: doc._id.toString(),
        tenantId: doc.tenantId,
        businessName: tenant?.businessName ?? '',
        ...(tenant?.phone ? { businessPhone: tenant.phone } : {}),
        customerName: doc.name,
        phone: doc.phone,
        createdAt: doc.createdAt,
      };
    });
  }
}
