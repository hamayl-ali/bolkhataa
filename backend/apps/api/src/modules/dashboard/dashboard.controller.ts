import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import {
  TenantContextMismatchError,
  TenantContextMissingError,
} from '../../core/tenantContext.js';
import { DashboardService } from './dashboard.service.js';

const SalesQuerySchema = z.object({
  period: z.enum(['today', 'week', 'month']).default('today'),
});

const DuesQuerySchema = z.object({
  customerName: z.string().trim().min(1).max(200).optional(),
});

const BestCustomerQuerySchema = z.object({
  period: z.enum(['today', 'week', 'month', 'all']).default('month'),
});

function handleDashboardError(err: unknown, req: Request, res: Response): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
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

  logger.error({ err, requestId: req.requestId }, 'Unhandled dashboard controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class DashboardController {
  constructor(private readonly dashboardService: DashboardService = new DashboardService()) {}

  getSummary = async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await this.dashboardService.getSummary();
      res.status(200).json({
        ...result,
        requestId: req.requestId,
      });
    } catch (err) {
      handleDashboardError(err, req, res);
    }
  };

  getSales = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = SalesQuerySchema.parse(req.query);
      const result = await this.dashboardService.getSalesByPeriod(query.period);
      res.status(200).json({
        ...result,
        requestId: req.requestId,
      });
    } catch (err) {
      handleDashboardError(err, req, res);
    }
  };

  getDues = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = DuesQuerySchema.parse(req.query);
      const result = await this.dashboardService.getPendingDues(query.customerName);
      res.status(200).json({
        ...result,
        requestId: req.requestId,
      });
    } catch (err) {
      handleDashboardError(err, req, res);
    }
  };

  getBestCustomer = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = BestCustomerQuerySchema.parse(req.query);
      const result = await this.dashboardService.getBestCustomer(query.period);
      res.status(200).json({
        ...result,
        requestId: req.requestId,
      });
    } catch (err) {
      handleDashboardError(err, req, res);
    }
  };
}
