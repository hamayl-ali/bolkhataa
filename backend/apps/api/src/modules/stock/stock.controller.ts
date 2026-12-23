import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import {
  TenantContextMismatchError,
  TenantContextMissingError,
} from '../../core/tenantContext.js';
import { StockError, StockService } from './stock.service.js';

const UpsertStockSchema = z.object({
  itemName: z.string().trim().min(1).max(200),
  quantityDelta: z.coerce.number().finite(),
  unitPrice: z.coerce.number().finite().min(0).optional(),
  unit: z.string().trim().min(1).max(32).optional(),
  lowStockThreshold: z.coerce.number().finite().min(0).optional(),
});

const ListStockQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  lowStockOnly: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((val) => val === 'true' || val === '1'),
});

const StockStatusQuerySchema = z.object({
  itemName: z.string().trim().min(1).max(200).optional(),
});

function handleStockError(err: unknown, req: Request, res: Response): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      requestId: req.requestId,
    });
    return;
  }

  if (err instanceof StockError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      requestId: req.requestId,
    });
    return;
  }

  if (err instanceof TenantContextMismatchError || err instanceof TenantContextMissingError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      requestId: req.requestId,
    });
    return;
  }

  logger.error({ err, requestId: req.requestId }, 'Unhandled stock controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class StockController {
  constructor(private readonly stockService: StockService = new StockService()) {}

  upsertStock = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = UpsertStockSchema.parse(req.body);
      const item = await this.stockService.upsertStock(body);
      res.status(200).json({
        item,
        requestId: req.requestId,
      });
    } catch (err) {
      handleStockError(err, req, res);
    }
  };

  listStock = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = ListStockQuerySchema.parse(req.query);
      const items = await this.stockService.listStock({
        search: query.search,
        lowStockOnly: query.lowStockOnly,
      });
      res.status(200).json({
        items,
        count: items.length,
        requestId: req.requestId,
      });
    } catch (err) {
      handleStockError(err, req, res);
    }
  };

  getStockStatus = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = StockStatusQuerySchema.parse(req.query);
      const status = await this.stockService.getStockStatus(query.itemName);
      res.status(200).json({
        ...status,
        requestId: req.requestId,
      });
    } catch (err) {
      handleStockError(err, req, res);
    }
  };
}
