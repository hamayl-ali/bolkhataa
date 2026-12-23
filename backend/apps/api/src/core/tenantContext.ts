import { AsyncLocalStorage } from 'node:async_hooks';

export type UserRole = 'owner' | 'customer';

export interface TenantContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: UserRole;
  readonly phone: string;
  readonly requestId?: string;
}

export class TenantContextMissingError extends Error {
  readonly code = 'TENANT_CONTEXT_MISSING';
  readonly statusCode = 500;

  constructor(message = 'Tenant context is required for tenant-scoped database operations') {
    super(message);
    this.name = 'TenantContextMissingError';
  }
}

export class TenantContextMismatchError extends Error {
  readonly code = 'TENANT_CONTEXT_MISMATCH';
  readonly statusCode = 403;

  constructor(message = 'Supplied tenantId conflicts with active tenant context') {
    super(message);
    this.name = 'TenantContextMismatchError';
  }
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function runWithTenantContext<T>(context: TenantContext, fn: () => T): T {
  return tenantStorage.run(context, fn);
}

export function getTenantContext(): TenantContext | undefined {
  return tenantStorage.getStore();
}

export function requireTenantContext(): TenantContext {
  const ctx = tenantStorage.getStore();
  if (!ctx || !ctx.tenantId || ctx.tenantId.trim().length === 0) {
    throw new TenantContextMissingError();
  }
  return ctx;
}

export function requireTenantId(): string {
  return requireTenantContext().tenantId;
}
