import { describe, expect, it } from 'vitest';
import { maskPhoneNumbers, sanitizeLogPayload } from './logger.js';

describe('logger PII masking', () => {
  it('masks Pakistani mobile numbers in local and international formats', () => {
    expect(maskPhoneNumbers('OTP sent to 0300-1234567')).toBe('OTP sent to 03**-***4567');
    expect(maskPhoneNumbers('Customer +923211234567 created')).toBe(
      'Customer +923**-***4567 created',
    );
  });

  it('redacts sensitive credential keys recursively', () => {
    const sanitized = sanitizeLogPayload({
      phone: '03001234567',
      otp: '123456',
      nested: { token: 'secret-jwt' },
    });
    expect(sanitized).toEqual({
      phone: '03**-***4567',
      otp: '[REDACTED]',
      nested: { token: '[REDACTED]' },
    });
  });
});
