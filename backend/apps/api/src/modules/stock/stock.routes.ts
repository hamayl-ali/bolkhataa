import { Router } from 'express';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { StockController } from './stock.controller.js';
import { StockService } from './stock.service.js';

export interface StockRouterOptions {
  readonly stockService?: StockService;
}

export function createStockRouter(options: StockRouterOptions = {}): Router {
  const router = Router();
  const controller = new StockController(options.stockService ?? new StockService());

  router.use(requireAuth, requireRole('owner'));

  router.get('/', controller.listStock);
  router.get('/status', controller.getStockStatus);
  router.post('/', controller.upsertStock);
  router.post('/upsert', controller.upsertStock);

  return router;
}
