import crypto from 'node:crypto';
import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';
import type { UserRole } from '../../core/tenantContext.js';

export interface IOtp {
  phone: string;
  role: UserRole;
  codeHash: string;
  attempts: number;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type OtpDocument = HydratedDocument<IOtp>;

const otpSchema = new Schema<IOtp>(
  {
    phone: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    role: {
      type: String,
      enum: ['owner', 'customer'],
      required: true,
    },
    codeHash: {
      type: String,
      required: true,
    },
    attempts: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expires: 0 },
    },
  },
  {
    timestamps: true,
  },
);

otpSchema.index({ phone: 1, role: 1 }, { unique: true });

export const OtpModel: Model<IOtp> =
  (mongoose.models.Otp as Model<IOtp> | undefined) ?? mongoose.model<IOtp>('Otp', otpSchema);

export function generateOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export function hashOtpCode(code: string, saltHex?: string): string {
  const salt = saltHex ?? crypto.randomBytes(16).toString('hex');
  const digest = crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
  return `${salt}:${digest}`;
}

export function verifyOtpHash(code: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) {
    return false;
  }
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }

  const computedHex = crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const computedBuf = Buffer.from(computedHex, 'hex');

  if (expectedBuf.length !== computedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, computedBuf);
}
