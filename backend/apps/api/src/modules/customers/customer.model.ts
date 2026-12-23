import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';
import { tenantPlugin } from '../../core/tenantPlugin.js';

export interface ICustomer {
  tenantId: string;
  name: string;
  phone: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

export type CustomerDocument = HydratedDocument<ICustomer>;

const customerSchema = new Schema<ICustomer>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 500,
    },
  },
  {
    timestamps: true,
  },
);

customerSchema.plugin(tenantPlugin);

customerSchema.index({ tenantId: 1, phone: 1 }, { unique: true });
customerSchema.index({ tenantId: 1, name: 1 });

export const CustomerModel: Model<ICustomer> =
  (mongoose.models.Customer as Model<ICustomer> | undefined) ??
  mongoose.model<ICustomer>('Customer', customerSchema);
