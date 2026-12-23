import mongoose, { Schema, type Document, type Model } from 'mongoose';
import { tenantPlugin } from '../../core/tenantPlugin.js';

export interface IStockItem extends Document {
  tenantId: string;
  itemName: string;
  normalizedName: string;
  quantity: number;
  unitPrice: number;
  unit: string;
  lowStockThreshold: number;
  createdAt: Date;
  updatedAt: Date;
}

export function normalizeStockName(itemName: string): string {
  return itemName.trim().toLowerCase().replace(/\s+/g, ' ');
}

const stockItemSchema = new Schema<IStockItem>(
  {
    itemName: {
      type: String,
      required: true,
      trim: true,
    },
    normalizedName: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    quantity: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    unitPrice: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    unit: {
      type: String,
      required: true,
      trim: true,
      default: 'pcs',
    },
    lowStockThreshold: {
      type: Number,
      required: true,
      default: 5,
      min: 0,
    },
  },
  {
    timestamps: true,
  },
);

stockItemSchema.plugin(tenantPlugin);
stockItemSchema.index({ tenantId: 1, normalizedName: 1 }, { unique: true });

export const StockItemModel: Model<IStockItem> =
  (mongoose.models.StockItem as Model<IStockItem> | undefined) ??
  mongoose.model<IStockItem>('StockItem', stockItemSchema);
