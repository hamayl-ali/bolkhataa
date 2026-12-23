import { CacheService, dashboardSummaryKey } from '../../core/redis.js';
import { requireTenantId } from '../../core/tenantContext.js';
import {
  normalizeStockName,
  StockItemModel,
  type IStockItem,
} from './stock.model.js';

export class StockError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'StockError';
  }
}

export interface UpsertStockInput {
  readonly itemName: string;
  readonly quantityDelta: number;
  readonly unitPrice?: number;
  readonly unit?: string;
  readonly lowStockThreshold?: number;
}

export interface ListStockOptions {
  readonly search?: string;
  readonly lowStockOnly?: boolean;
}

export interface StockItemDto {
  readonly id: string;
  readonly tenantId: string;
  readonly itemName: string;
  readonly normalizedName: string;
  readonly quantity: number;
  readonly unitPrice: number;
  readonly unit: string;
  readonly lowStockThreshold: number;
  readonly isLowStock: boolean;
  readonly updatedAt: string;
}

export interface StockStatusResult {
  readonly item: StockItemDto | null;
  readonly items: StockItemDto[];
  readonly totalItems: number;
  readonly lowStockCount: number;
  readonly totalInventoryValue: number;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toDto(doc: Pick<IStockItem, '_id' | 'tenantId' | 'itemName' | 'normalizedName' | 'quantity' | 'unitPrice' | 'unit' | 'lowStockThreshold' | 'updatedAt'>): StockItemDto {
  return {
    id: String(doc._id),
    tenantId: doc.tenantId,
    itemName: doc.itemName,
    normalizedName: doc.normalizedName,
    quantity: doc.quantity,
    unitPrice: doc.unitPrice,
    unit: doc.unit,
    lowStockThreshold: doc.lowStockThreshold,
    isLowStock: doc.quantity <= doc.lowStockThreshold,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : new Date().toISOString(),
  };
}

export class StockService {
  constructor(private readonly cacheService?: CacheService) {}

  async upsertStock(input: UpsertStockInput): Promise<StockItemDto> {
    const tenantId = requireTenantId();
    const trimmedName = input.itemName.trim();
    if (!trimmedName) {
      throw new StockError('INVALID_ITEM_NAME', 400, 'Item name is required');
    }
    if (!Number.isFinite(input.quantityDelta)) {
      throw new StockError('INVALID_QUANTITY', 400, 'Quantity delta must be a finite number');
    }
    if (input.unitPrice !== undefined && (!Number.isFinite(input.unitPrice) || input.unitPrice < 0)) {
      throw new StockError('INVALID_UNIT_PRICE', 400, 'Unit price must be a non-negative number');
    }
    if (
      input.lowStockThreshold !== undefined &&
      (!Number.isFinite(input.lowStockThreshold) || input.lowStockThreshold < 0)
    ) {
      throw new StockError(
        'INVALID_THRESHOLD',
        400,
        'Low stock threshold must be a non-negative number',
      );
    }

    const normalizedName = normalizeStockName(trimmedName);
    const trimmedUnit = input.unit?.trim();

    if (input.quantityDelta < 0) {
      const setFields: Record<string, unknown> = {};
      if (input.unitPrice !== undefined) {
        setFields.unitPrice = input.unitPrice;
      }
      if (trimmedUnit) {
        setFields.unit = trimmedUnit;
      }
      if (input.lowStockThreshold !== undefined) {
        setFields.lowStockThreshold = input.lowStockThreshold;
      }

      const updateDoc: Record<string, unknown> = {
        $inc: { quantity: input.quantityDelta },
      };
      if (Object.keys(setFields).length > 0) {
        updateDoc.$set = setFields;
      }

      const updated = await StockItemModel.findOneAndUpdate(
        {
          normalizedName,
          quantity: { $gte: Math.abs(input.quantityDelta) },
        },
        updateDoc,
        { new: true, runValidators: true },
      );

      if (!updated) {
        const existing = await StockItemModel.findOne({ normalizedName }).lean();
        const available = existing ? existing.quantity : 0;
        throw new StockError(
          'INSUFFICIENT_STOCK',
          400,
          `Insufficient stock for "${trimmedName}": available ${available}, requested change ${input.quantityDelta}`,
        );
      }

      await this.cacheService?.del(dashboardSummaryKey(tenantId));
      return toDto(updated);
    }

    const setFields: Record<string, unknown> = {
      itemName: trimmedName,
    };
    const setOnInsertFields: Record<string, unknown> = {
      normalizedName,
    };

    if (input.unitPrice !== undefined) {
      setFields.unitPrice = input.unitPrice;
    } else {
      setOnInsertFields.unitPrice = 0;
    }

    if (trimmedUnit) {
      setFields.unit = trimmedUnit;
    } else {
      setOnInsertFields.unit = 'pcs';
    }

    if (input.lowStockThreshold !== undefined) {
      setFields.lowStockThreshold = input.lowStockThreshold;
    } else {
      setOnInsertFields.lowStockThreshold = 5;
    }

    const upserted = await StockItemModel.findOneAndUpdate(
      { normalizedName },
      {
        $inc: { quantity: input.quantityDelta },
        $set: setFields,
        $setOnInsert: setOnInsertFields,
      },
      {
        new: true,
        upsert: true,
        runValidators: true,
        setDefaultsOnInsert: true,
      },
    );

    if (!upserted) {
      throw new StockError('STOCK_UPSERT_FAILED', 500, 'Failed to upsert stock item');
    }

    await this.cacheService?.del(dashboardSummaryKey(tenantId));
    return toDto(upserted);
  }

  async listStock(options: ListStockOptions = {}): Promise<StockItemDto[]> {
    requireTenantId();
    const filter: Record<string, unknown> = {};

    const search = options.search?.trim();
    if (search) {
      const regex = new RegExp(escapeRegex(normalizeStockName(search)), 'i');
      filter.normalizedName = regex;
    }

    if (options.lowStockOnly) {
      filter.$expr = { $lte: ['$quantity', '$lowStockThreshold'] };
    }

    const docs = await StockItemModel.find(filter).sort({ normalizedName: 1 }).lean();
    return docs.map((doc) => toDto(doc));
  }

  async getStockStatus(itemName?: string): Promise<StockStatusResult> {
    requireTenantId();
    const trimmed = itemName?.trim();

    if (trimmed) {
      const normalized = normalizeStockName(trimmed);
      let docs = await StockItemModel.find({ normalizedName: normalized }).lean();

      if (docs.length === 0) {
        docs = await StockItemModel.find({
          normalizedName: new RegExp(escapeRegex(normalized), 'i'),
        })
          .sort({ normalizedName: 1 })
          .lean();
      }

      const items = docs.map((doc) => toDto(doc));
      return {
        item: items[0] ?? null,
        items,
        totalItems: items.length,
        lowStockCount: items.filter((item) => item.isLowStock).length,
        totalInventoryValue: items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0),
      };
    }

    const items = await this.listStock();
    return {
      item: null,
      items,
      totalItems: items.length,
      lowStockCount: items.filter((item) => item.isLowStock).length,
      totalInventoryValue: items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0),
    };
  }
}
