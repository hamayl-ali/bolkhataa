import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';
import { LANGUAGE_CODES, type LanguageCode } from '@bolkhata/shared';

export interface ITenant {
  phone: string;
  businessName: string;
  language: LanguageCode;
  onboarded: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type TenantDocument = HydratedDocument<ITenant>;

const tenantSchema = new Schema<ITenant>(
  {
    phone: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    businessName: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    language: {
      type: String,
      enum: LANGUAGE_CODES,
      default: 'urd',
      required: true,
    },
    onboarded: {
      type: Boolean,
      default: false,
      required: true,
    },
  },
  {
    timestamps: true,
  },
);

export const TenantModel: Model<ITenant> =
  (mongoose.models.Tenant as Model<ITenant> | undefined) ??
  mongoose.model<ITenant>('Tenant', tenantSchema);
