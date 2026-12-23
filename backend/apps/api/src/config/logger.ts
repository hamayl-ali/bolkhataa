import pino from 'pino';

const PK_PHONE_REGEX = /(\+?92|0)3\d{2}[-\s]?\d{3}(\d{4})/g;

export function maskPhoneNumbers(input: string): string {
  return input.replace(PK_PHONE_REGEX, (_match, prefix: string, last4: string) => {
    return `${prefix}3**-***${last4}`;
  });
}

export function sanitizeLogPayload(value: unknown): unknown {
  if (typeof value === 'string') {
    return maskPhoneNumbers(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeLogPayload);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (['password', 'otp', 'token', 'authorization', 'refreshToken'].includes(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLogPayload(v);
      }
    }
    return out;
  }
  return value;
}

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  base: { service: 'bolkhata-api' },
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'otp', 'password', 'token'],
    censor: '[REDACTED]',
  },
  hooks: {
    logMethod(args, method) {
      const sanitized = args.map((arg) => sanitizeLogPayload(arg));
      method.apply(this, sanitized as Parameters<typeof method>);
    },
  },
});
