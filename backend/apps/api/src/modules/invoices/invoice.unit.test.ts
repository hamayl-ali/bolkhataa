import { describe, expect, it } from 'vitest';
import { formatInvoiceNumber } from './invoice-counter.model.js';
import {
  computeInvoiceStatus,
  computeInvoiceTotals,
  InvoiceError,
  roundMoney,
} from './invoice.service.js';

describe('Invoice pure calculations (unit)', () => {
  describe('formatInvoiceNumber', () => {
    it('pads sequence numbers to 4 digits with INV- prefix', () => {
      expect(formatInvoiceNumber(1)).toBe('INV-0001');
      expect(formatInvoiceNumber(42)).toBe('INV-0042');
      expect(formatInvoiceNumber(9999)).toBe('INV-9999');
      expect(formatInvoiceNumber(10000)).toBe('INV-10000');
    });

    it('rejects non-positive or non-integer sequences', () => {
      expect(() => formatInvoiceNumber(0)).toThrow();
      expect(() => formatInvoiceNumber(-3)).toThrow();
      expect(() => formatInvoiceNumber(1.5)).toThrow();
    });
  });

  describe('computeInvoiceTotals', () => {
    it('computes lineTotals, subtotal, and total accurately', () => {
      const result = computeInvoiceTotals(
        [
          { name: 'Chawal 5kg', quantity: 2, unitPrice: 1250 },
          { name: 'Ghee 1kg', quantity: 1.5, unitPrice: 540 },
        ],
        110,
      );

      expect(result.items).toEqual([
        { name: 'Chawal 5kg', quantity: 2, unitPrice: 1250, lineTotal: 2500 },
        { name: 'Ghee 1kg', quantity: 1.5, unitPrice: 540, lineTotal: 810 },
      ]);
      expect(result.subtotal).toBe(3310);
      expect(result.discount).toBe(110);
      expect(result.total).toBe(3200);
    });

    it('clamps discount to subtotal so total never goes negative', () => {
      const result = computeInvoiceTotals(
        [{ name: 'Atta', quantity: 1, unitPrice: 500 }],
        900,
      );

      expect(result.subtotal).toBe(500);
      expect(result.discount).toBe(500);
      expect(result.total).toBe(0);
    });

    it('throws InvoiceError for empty items or invalid item values', () => {
      expect(() => computeInvoiceTotals([])).toThrow(InvoiceError);
      expect(() =>
        computeInvoiceTotals([{ name: '  ', quantity: 1, unitPrice: 100 }]),
      ).toThrow(InvoiceError);
      expect(() =>
        computeInvoiceTotals([{ name: 'Sugar', quantity: 0, unitPrice: 100 }]),
      ).toThrow(InvoiceError);
      expect(() =>
        computeInvoiceTotals([{ name: 'Sugar', quantity: 1, unitPrice: -10 }]),
      ).toThrow(InvoiceError);
      expect(() =>
        computeInvoiceTotals([{ name: 'Sugar', quantity: 1, unitPrice: 100 }], -50),
      ).toThrow(InvoiceError);
    });
  });

  describe('computeInvoiceStatus', () => {
    it('transitions cleanly across unpaid, partly_paid, and paid', () => {
      expect(computeInvoiceStatus(1000, 0)).toBe('unpaid');
      expect(computeInvoiceStatus(1000, 400)).toBe('partly_paid');
      expect(computeInvoiceStatus(1000, 1000)).toBe('paid');
      expect(computeInvoiceStatus(1000, 1200)).toBe('paid');
      expect(computeInvoiceStatus(0, 0)).toBe('paid');
    });

    it('rounds fractional currency cleanly', () => {
      expect(roundMoney(0.1 + 0.2)).toBe(0.3);
    });
  });
});
