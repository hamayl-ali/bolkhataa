import { Router } from 'express';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';

export interface DashboardRouterOptions {
  readonly dashboardService?: DashboardService;
}

export function createDashboardRouter(options: DashboardRouterOptions = {}): Router {
  const router = Router();
  const controller = new DashboardController(options.dashboardService ?? new DashboardService());

  router.use(requireAuth, requireRole('owner'));

  router.get('/summary', controller.getSummary);
  router.get('/sales', controller.getSales);
  router.get('/dues', controller.getDues);
  router.get('/best-customer', controller.getBestCustomer);

  return router;
}
