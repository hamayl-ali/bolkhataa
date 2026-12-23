import { Router } from 'express';
import { requireAuth, requireRole } from '../../core/middleware/auth.js';
import { CustomerService } from '../customers/customer.service.js';
import { ReminderController } from './reminder.controller.js';
import { ReminderService, type OnReminderSentCallback } from './reminder.service.js';

export interface ReminderRouterOptions {
  readonly reminderService?: ReminderService;
  readonly customerService?: CustomerService;
  readonly onReminderSent?: OnReminderSentCallback;
}

export function createReminderRouter(options: ReminderRouterOptions = {}): Router {
  const router = Router();
  const service =
    options.reminderService ??
    new ReminderService(options.customerService ?? new CustomerService(), options.onReminderSent);
  const controller = new ReminderController(service);

  router.get('/my', requireAuth, requireRole('customer'), controller.listMyReminders);
  router.patch('/:id/read', requireAuth, requireRole('customer'), controller.markAsRead);
  router.post('/', requireAuth, requireRole('owner'), controller.sendReminder);
  router.get('/', requireAuth, requireRole('owner'), controller.listOwnerReminders);

  return router;
}
