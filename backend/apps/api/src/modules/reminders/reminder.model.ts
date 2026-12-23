import mongoose, { Schema, type HydratedDocument, type Model } from 'mongoose';
import { tenantPlugin } from '../../core/tenantPlugin.js';

export type ReminderStatus = 'sent' | 'read';

export interface IReminder {
  tenantId: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
  message: string;
  amount?: number;
  status: ReminderStatus;
  createdAt: Date;
  updatedAt: Date;
}

export type ReminderDocument = HydratedDocument<IReminder>;

const reminderSchema = new Schema<IReminder>(
  {
    customerId: {
      type: String,
      required: true,
      trim: true,
    },
    customerName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    customerPhone: {
      type: String,
      required: true,
      trim: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    amount: {
      type: Number,
      min: 0,
    },
    status: {
      type: String,
      enum: ['sent', 'read'],
      default: 'sent',
      required: true,
    },
  },
  {
    timestamps: true,
  },
);

reminderSchema.plugin(tenantPlugin);

reminderSchema.index({ tenantId: 1, customerId: 1, createdAt: -1 });
reminderSchema.index({ customerPhone: 1, createdAt: -1 });

export const ReminderModel: Model<IReminder> =
  (mongoose.models.Reminder as Model<IReminder> | undefined) ??
  mongoose.model<IReminder>('Reminder', reminderSchema);
