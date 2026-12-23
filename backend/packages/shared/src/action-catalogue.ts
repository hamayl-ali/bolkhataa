import { z } from 'zod';

const PositiveMoney = z.number().finite().positive().max(100_000_000);
const NonEmptyText = z.string().trim().min(1).max(200);
const PeriodEnum = z.enum(['today', 'week', 'month', 'all']);

export const InvoiceLineItemSchema = z.object({
  name: NonEmptyText,
  quantity: z.number().finite().positive().default(1),
  unitPrice: PositiveMoney,
});

export const ActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('CREATE_INVOICE'),
    customerName: NonEmptyText,
    items: z.array(InvoiceLineItemSchema).min(1),
    totalAmount: PositiveMoney,
    notes: z.string().trim().max(500).optional(),
  }),
  z.object({
    type: z.literal('RECORD_PAYMENT'),
    customerName: NonEmptyText,
    amount: PositiveMoney,
    invoiceNumber: z.string().trim().min(1).max(64).optional(),
  }),
  z.object({
    type: z.literal('APPLY_DISCOUNT'),
    customerName: NonEmptyText,
    amount: PositiveMoney,
    invoiceNumber: z.string().trim().min(1).max(64).optional(),
  }),
  z.object({
    type: z.literal('UPSERT_STOCK'),
    itemName: NonEmptyText,
    quantityDelta: z.number().finite(),
    unitPrice: PositiveMoney.optional(),
    unit: z.string().trim().max(32).optional(),
  }),
  z.object({
    type: z.literal('ADD_CUSTOMER'),
    name: NonEmptyText,
    phone: z.string().trim().regex(/^\+?[0-9\-\s]{10,16}$/, 'Invalid phone number format'),
  }),
  z.object({
    type: z.literal('SEND_REMINDER'),
    customerName: NonEmptyText,
    message: z.string().trim().max(300).optional(),
  }),
  z.object({
    type: z.literal('QUERY_SALES_SUMMARY'),
    period: z.enum(['today', 'week', 'month']).default('today'),
  }),
  z.object({
    type: z.literal('QUERY_PENDING_DUES'),
    customerName: NonEmptyText.optional(),
  }),
  z.object({
    type: z.literal('QUERY_BEST_CUSTOMER'),
    period: PeriodEnum.default('month'),
  }),
  z.object({
    type: z.literal('QUERY_STOCK_STATUS'),
    itemName: NonEmptyText.optional(),
  }),
  z.object({
  type: z.literal('QUERY_INVOICES'),
  period: PeriodEnum.default('today'),
}),
]);

export const InterpretedCommandSchema = z.object({
  status: z.enum(['ready', 'needs_clarification', 'unsupported']),
  confidence: z.number().min(0).max(1),
  actions: z.array(ActionSchema).default([]),
  clarificationQuestion: z.string().trim().max(300).optional(),
  unsupportedReason: z.string().trim().max(300).optional(),
}).superRefine((val, ctx) => {
  if (val.status === 'ready' && val.actions.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Ready command must contain at least one validated action',
      path: ['actions'],
    });
  }
  if (val.status === 'needs_clarification' && !val.clarificationQuestion) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Clarification status requires a clarificationQuestion',
      path: ['clarificationQuestion'],
    });
  }
  if (val.status === 'unsupported' && !val.unsupportedReason) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Unsupported status requires an unsupportedReason',
      path: ['unsupportedReason'],
    });
  }
});

export type BusinessAction = z.infer<typeof ActionSchema>;
export type InterpretedCommand = z.infer<typeof InterpretedCommandSchema>;

export const MUTATING_ACTION_TYPES = new Set<BusinessAction['type']>([
  'CREATE_INVOICE',
  'RECORD_PAYMENT',
  'APPLY_DISCOUNT',
  'UPSERT_STOCK',
  'ADD_CUSTOMER',
  'SEND_REMINDER',
]);
