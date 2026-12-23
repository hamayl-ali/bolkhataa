import { Router } from 'express';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { InvoiceController } from './invoice.controller.js';
import { InvoiceService } from './invoice.service.js';

export interface InvoiceRouterOptions {
  readonly invoiceService?: InvoiceService;
}

export function createInvoiceRouter(options: InvoiceRouterOptions = {}): Router {
  const router = Router();
  const controller = new InvoiceController(options.invoiceService ?? new InvoiceService());

  // Customer portal route (registered before /:id to avoid path collision)
  router.get(
    '/portal/my',
    requireAuth,
    requireRole('customer'),
    controller.listCustomerPortalInvoices,
  );

  // Owner routes
  router.get('/', requireAuth, requireRole('owner'), controller.listInvoices);
  router.post('/', requireAuth, requireRole('owner'), controller.createInvoice);
  router.get('/:id', requireAuth, requireRole('owner'), controller.getInvoiceById);
  router.post('/:id/discount', requireAuth, requireRole('owner'), controller.applyDiscount);

  return router;
}
