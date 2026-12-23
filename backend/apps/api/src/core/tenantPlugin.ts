import type { Aggregate, Document, Query, Schema } from 'mongoose';
import {
  requireTenantId,
  TenantContextMismatchError,
} from './tenantContext.js';

export interface TenantBypassOptions {
  bypassTenant?: boolean;
}

const QUERY_HOOKS = [
  'find',
  'findOne',
  'findOneAndUpdate',
  'findOneAndDelete',
  'updateOne',
  'updateMany',
  'deleteOne',
  'deleteMany',
  'countDocuments',
] as const;

const UPDATE_HOOKS = new Set<string>([
  'findOneAndUpdate',
  'updateOne',
  'updateMany',
]);

function assertNoConflictingTenantId(supplied: unknown, activeTenantId: string): void {
  if (supplied === undefined || supplied === null) {
    return;
  }
  if (typeof supplied === 'string') {
    if (supplied !== activeTenantId) {
      throw new TenantContextMismatchError();
    }
    return;
  }
  // Reject MongoDB operator objects (e.g. { $ne: '...' }, { $in: [...] }) on tenantId
  throw new TenantContextMismatchError(
    'Non-string tenantId filter operators are not permitted in tenant-scoped queries',
  );
}

function assertUpdateDoesNotReassignTenant(update: unknown, activeTenantId: string): void {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    return;
  }
  const updateObj = update as Record<string, unknown>;
  if ('tenantId' in updateObj) {
    assertNoConflictingTenantId(updateObj.tenantId, activeTenantId);
  }
  const setOp = updateObj.$set;
  if (setOp && typeof setOp === 'object' && !Array.isArray(setOp)) {
    const setObj = setOp as Record<string, unknown>;
    if ('tenantId' in setObj) {
      assertNoConflictingTenantId(setObj.tenantId, activeTenantId);
    }
  }
  const setOnInsert = updateObj.$setOnInsert;
  if (setOnInsert && typeof setOnInsert === 'object' && !Array.isArray(setOnInsert)) {
    const setOnInsertObj = setOnInsert as Record<string, unknown>;
    if ('tenantId' in setOnInsertObj) {
      assertNoConflictingTenantId(setOnInsertObj.tenantId, activeTenantId);
    }
  }
}

function enforceDocumentTenant(doc: Document): void {
  const bypass = Boolean((doc.$locals as TenantBypassOptions | undefined)?.bypassTenant);
  if (bypass) {
    return;
  }

  const activeTenantId = requireTenantId();
  const existing = doc.get('tenantId') as unknown;
  if (existing !== undefined && existing !== null && existing !== '') {
    assertNoConflictingTenantId(existing, activeTenantId);
  }
  doc.set('tenantId', activeTenantId);
}

export function tenantPlugin(schema: Schema): void {
  if (!schema.path('tenantId')) {
    schema.add({
      tenantId: {
        type: String,
        required: true,
        index: true,
        immutable: true,
      },
    });
  }

  schema.pre('validate', function (this: Document) {
    enforceDocumentTenant(this);
  });

  schema.pre('save', function (this: Document) {
    enforceDocumentTenant(this);
  });

  schema.pre('insertMany', function (docs: unknown) {
    const activeTenantId = requireTenantId();
    const list = Array.isArray(docs) ? docs : [docs];
    for (const item of list) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (record.tenantId !== undefined && record.tenantId !== null && record.tenantId !== '') {
        assertNoConflictingTenantId(record.tenantId, activeTenantId);
      }
      record.tenantId = activeTenantId;
    }
  });

  for (const hook of QUERY_HOOKS) {
    schema.pre(hook, function (this: Query<unknown, unknown>) {
      const options = this.getOptions() as TenantBypassOptions | undefined;
      if (options?.bypassTenant === true) {
        return;
      }

      const activeTenantId = requireTenantId();
      const filter = this.getFilter() as Record<string, unknown>;

      if ('tenantId' in filter) {
        assertNoConflictingTenantId(filter.tenantId, activeTenantId);
      }

      if (UPDATE_HOOKS.has(hook)) {
        assertUpdateDoesNotReassignTenant(this.getUpdate(), activeTenantId);
      }

      this.setQuery({ ...filter, tenantId: activeTenantId });
    });
  }

  schema.pre('aggregate', function (this: Aggregate<unknown[]>) {
    const options = this.options as TenantBypassOptions | undefined;
    if (options?.bypassTenant === true) {
      return;
    }

    const activeTenantId = requireTenantId();
    this.pipeline().unshift({ $match: { tenantId: activeTenantId } });
  });
}
