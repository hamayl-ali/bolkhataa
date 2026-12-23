import { Router } from 'express';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { CustomerController } from './customer.controller.js';
import { CustomerService } from './customer.service.js';

export interface CustomerRouterOptions {
  readonly customerService?: CustomerService;
}

export function createCustomerRouter(options: CustomerRouterOptions = {}): Router {
  const router = Router();
  const controller = new CustomerController(options.customerService ?? new CustomerService());

  router.get('/portal/me', requireAuth, requireRole('customer'), controller.portalMe);
  router.get('/resolve', requireAuth, requireRole('owner'), controller.resolveByName);
  router.get('/', requireAuth, requireRole('owner'), controller.listCustomers);
  router.post('/', requireAuth, requireRole('owner'), controller.createCustomer);
  router.get('/:id', requireAuth, requireRole('owner'), controller.getCustomerById);

  return router;
}
