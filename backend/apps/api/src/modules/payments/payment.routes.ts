import { Router } from 'express';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { PaymentController } from './payment.controller.js';
import { PaymentService } from './payment.service.js';

export interface PaymentRouterOptions {
  readonly paymentService?: PaymentService;
}

export function createPaymentRouter(options: PaymentRouterOptions = {}): Router {
  const router = Router();
  const controller = new PaymentController(options.paymentService ?? new PaymentService());

  // Customer portal route
  router.get(
    '/portal/my',
    requireAuth,
    requireRole('customer'),
    controller.listCustomerPortalPayments,
  );

  // Owner routes
  router.get('/', requireAuth, requireRole('owner'), controller.listPayments);
  router.post('/', requireAuth, requireRole('owner'), controller.recordPayment);

  return router;
}
