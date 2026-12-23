import { describe, expect, it } from 'vitest';
import { InterpretedCommandSchema, SUPPORTED_LANGUAGES } from './index.js';

describe('@bolkhata/shared', () => {
  it('supports at least 5 Pakistani languages in RTL native script', () => {
    expect(SUPPORTED_LANGUAGES.length).toBeGreaterThanOrEqual(5);
    for (const lang of SUPPORTED_LANGUAGES) {
      expect(lang.dir).toBe('rtl');
      expect(lang.nativeName.length).toBeGreaterThan(0);
    }
  });

  it('validates multi-action commands from one spoken sentence', () => {
    const result = InterpretedCommandSchema.safeParse({
      status: 'ready',
      confidence: 0.94,
      actions: [
        { type: 'APPLY_DISCOUNT', customerName: 'Ahmed', amount: 500 },
        { type: 'QUERY_BEST_CUSTOMER', period: 'month' },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('rejects unknown action types and negative amounts', () => {
    const unknown = InterpretedCommandSchema.safeParse({
      status: 'ready',
      confidence: 0.9,
      actions: [{ type: 'DELETE_DATABASE' }],
    });
    expect(unknown.success).toBe(false);

    const negative = InterpretedCommandSchema.safeParse({
      status: 'ready',
      confidence: 0.9,
      actions: [{ type: 'RECORD_PAYMENT', customerName: 'Ahmed', amount: -100 }],
    });
    expect(negative.success).toBe(false);
  });

  it('enforces clarificationQuestion when status is needs_clarification', () => {
    const missing = InterpretedCommandSchema.safeParse({
      status: 'needs_clarification',
      confidence: 0.5,
      actions: [],
    });
    expect(missing.success).toBe(false);
  });
});
