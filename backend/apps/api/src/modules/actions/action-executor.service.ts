import {
  ActionSchema,
  MUTATING_ACTION_TYPES,
  type BusinessAction,
} from '@bolkhata/shared';
import type { DisambiguationCandidate } from '../voice/pending-action.model.js';

export type CreateInvoiceAction = Extract<BusinessAction, { type: 'CREATE_INVOICE' }>;
export type RecordPaymentAction = Extract<BusinessAction, { type: 'RECORD_PAYMENT' }>;
export type ApplyDiscountAction = Extract<BusinessAction, { type: 'APPLY_DISCOUNT' }>;
export type UpsertStockAction = Extract<BusinessAction, { type: 'UPSERT_STOCK' }>;
export type AddCustomerAction = Extract<BusinessAction, { type: 'ADD_CUSTOMER' }>;
export type SendReminderAction = Extract<BusinessAction, { type: 'SEND_REMINDER' }>;
export type QuerySalesSummaryAction = Extract<BusinessAction, { type: 'QUERY_SALES_SUMMARY' }>;
export type QueryPendingDuesAction = Extract<BusinessAction, { type: 'QUERY_PENDING_DUES' }>;
export type QueryBestCustomerAction = Extract<BusinessAction, { type: 'QUERY_BEST_CUSTOMER' }>;
export type QueryStockStatusAction = Extract<BusinessAction, { type: 'QUERY_STOCK_STATUS' }>;

export interface ResolvedCustomer {
  readonly id: string;
  readonly name: string;
  readonly phone?: string;
}

export interface ActionExecutionContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly commandId: string;
  readonly selectedCustomerId?: string;
}

export interface ActionHandlers {
  readonly createInvoice?: (
    action: CreateInvoiceAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly recordPayment?: (
    action: RecordPaymentAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly applyDiscount?: (
    action: ApplyDiscountAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly upsertStock?: (
    action: UpsertStockAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly addCustomer?: (
    action: AddCustomerAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly sendReminder?: (
    action: SendReminderAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly querySalesSummary?: (
    action: QuerySalesSummaryAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly queryPendingDues?: (
    action: QueryPendingDuesAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly queryBestCustomer?: (
    action: QueryBestCustomerAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly queryStockStatus?: (
    action: QueryStockStatusAction,
    ctx: ActionExecutionContext,
  ) => Promise<unknown>;
  readonly resolveCustomerByName?: (
    name: string,
    ctx: ActionExecutionContext,
  ) => Promise<ResolvedCustomer[]>;
}

export interface ExecutedActionResult {
  readonly type: BusinessAction['type'];
  readonly result: unknown;
}

export interface ActionExecutionSummary {
  readonly executedCount: number;
  readonly results: readonly ExecutedActionResult[];
}

export class ActionExecutionError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ActionExecutionError';
  }
}

export function isMutatingAction(action: BusinessAction): boolean {
  return MUTATING_ACTION_TYPES.has(action.type);
}

export function hasMutatingActions(actions: readonly BusinessAction[]): boolean {
  return actions.some(isMutatingAction);
}

function assertNever(value: never): never {
  throw new ActionExecutionError(
    400,
    'UNKNOWN_ACTION',
    `Unsupported action type: ${String((value as { type?: unknown })?.type ?? value)}`,
  );
}

function extractCustomerName(action: BusinessAction): string | undefined {
  switch (action.type) {
    case 'CREATE_INVOICE':
    case 'RECORD_PAYMENT':
    case 'APPLY_DISCOUNT':
    case 'SEND_REMINDER':
    case 'QUERY_PENDING_DUES':
      return action.customerName;
    default:
      return undefined;
  }
}

export class ActionExecutorService {
  constructor(private readonly handlers: ActionHandlers = {}) {}

  validateActions(rawActions: readonly unknown[]): BusinessAction[] {
    if (!Array.isArray(rawActions) || rawActions.length === 0) {
      throw new ActionExecutionError(
        400,
        'NO_ACTIONS',
        'At least one validated business action is required',
      );
    }

    const validated: BusinessAction[] = [];
    for (const raw of rawActions) {
      const parsed = ActionSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ActionExecutionError(
          400,
          'INVALID_ACTION',
          `Invalid or unsupported business action: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        );
      }
      validated.push(parsed.data);
    }

    return validated;
  }

  async findDisambiguationCandidates(
    actions: readonly BusinessAction[],
    ctx: ActionExecutionContext,
  ): Promise<DisambiguationCandidate[] | undefined> {
    if (!this.handlers.resolveCustomerByName) {
      return undefined;
    }

    for (const action of actions) {
      const customerName = extractCustomerName(action);
      if (!customerName) {
        continue;
      }

      const matches = await this.handlers.resolveCustomerByName(customerName, ctx);
      if (matches.length > 1) {
        return matches.map((m) => ({
          customerId: m.id,
          name: m.name,
          phone: m.phone,
        }));
      }
    }

    return undefined;
  }

  async executeActions(
    rawActions: readonly unknown[],
    ctx: ActionExecutionContext,
    options: { readonly confirmed: boolean },
  ): Promise<ActionExecutionSummary> {
    const actions = this.validateActions(rawActions);

    if (hasMutatingActions(actions) && !options.confirmed) {
      throw new ActionExecutionError(
        403,
        'CONFIRMATION_REQUIRED',
        'Mutating actions cannot be executed before explicit owner confirmation',
      );
    }

    const results: ExecutedActionResult[] = [];
    for (const action of actions) {
      const result = await this.executeSingle(action, ctx);
      results.push({ type: action.type, result });
    }

    return {
      executedCount: results.length,
      results,
    };
  }

  private async executeSingle(
    action: BusinessAction,
    ctx: ActionExecutionContext,
  ): Promise<unknown> {
    switch (action.type) {
      case 'CREATE_INVOICE': {
        if (!this.handlers.createInvoice) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for CREATE_INVOICE is not configured',
          );
        }
        return this.handlers.createInvoice(action, ctx);
      }
      case 'RECORD_PAYMENT': {
        if (!this.handlers.recordPayment) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for RECORD_PAYMENT is not configured',
          );
        }
        return this.handlers.recordPayment(action, ctx);
      }
      case 'APPLY_DISCOUNT': {
        if (!this.handlers.applyDiscount) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for APPLY_DISCOUNT is not configured',
          );
        }
        return this.handlers.applyDiscount(action, ctx);
      }
      case 'UPSERT_STOCK': {
        if (!this.handlers.upsertStock) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for UPSERT_STOCK is not configured',
          );
        }
        return this.handlers.upsertStock(action, ctx);
      }
      case 'ADD_CUSTOMER': {
        if (!this.handlers.addCustomer) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for ADD_CUSTOMER is not configured',
          );
        }
        return this.handlers.addCustomer(action, ctx);
      }
      case 'SEND_REMINDER': {
        if (!this.handlers.sendReminder) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for SEND_REMINDER is not configured',
          );
        }
        return this.handlers.sendReminder(action, ctx);
      }
      case 'QUERY_SALES_SUMMARY': {
        if (!this.handlers.querySalesSummary) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for QUERY_SALES_SUMMARY is not configured',
          );
        }
        return this.handlers.querySalesSummary(action, ctx);
      }
      case 'QUERY_PENDING_DUES': {
        if (!this.handlers.queryPendingDues) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for QUERY_PENDING_DUES is not configured',
          );
        }
        return this.handlers.queryPendingDues(action, ctx);
      }
      case 'QUERY_BEST_CUSTOMER': {
        if (!this.handlers.queryBestCustomer) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for QUERY_BEST_CUSTOMER is not configured',
          );
        }
        return this.handlers.queryBestCustomer(action, ctx);
      }
      case 'QUERY_STOCK_STATUS': {
        if (!this.handlers.queryStockStatus) {
          throw new ActionExecutionError(
            501,
            'HANDLER_NOT_IMPLEMENTED',
            'Handler for QUERY_STOCK_STATUS is not configured',
          );
        }
        return this.handlers.queryStockStatus(action, ctx);
      }
      default:
        return assertNever(action);
    }
  }
}
