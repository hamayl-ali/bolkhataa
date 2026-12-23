import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import {
  TenantContextMismatchError,
  TenantContextMissingError,
} from '../../core/tenantContext.js';
import { TenantError } from '../tenant/tenant.service.js';
import { ReminderError, ReminderService } from './reminder.service.js';

const SendReminderSchema = z.object({
  customerId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(500),
  amount: z.number().finite().nonnegative().optional(),
});

const ListRemindersQuerySchema = z.object({
  customerId: z.string().trim().min(1).optional(),
});

function handleReminderError(err: unknown, req: Request, res: Response): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      requestId: req.requestId,
    });
    return;
  }

  if (
    err instanceof ReminderError ||
    err instanceof TenantError ||
    err instanceof TenantContextMissingError ||
    err instanceof TenantContextMismatchError
  ) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      requestId: req.requestId,
    });
    return;
  }

  logger.error({ err, requestId: req.requestId }, 'Unhandled reminder controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class ReminderController {
  constructor(private readonly reminderService: ReminderService = new ReminderService()) {}

  sendReminder = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = SendReminderSchema.parse(req.body);
      const reminder = await this.reminderService.sendReminder(body);
      res.status(201).json({ reminder, requestId: req.requestId });
    } catch (err) {
      handleReminderError(err, req, res);
    }
  };

  listOwnerReminders = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = ListRemindersQuerySchema.parse(req.query);
      const reminders = await this.reminderService.listTenantReminders(query.customerId);
      res.status(200).json({ reminders, requestId: req.requestId });
    } catch (err) {
      handleReminderError(err, req, res);
    }
  };

  listMyReminders = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const reminders = await this.reminderService.listCustomerReminders(req.user.phone);
      res.status(200).json({ reminders, requestId: req.requestId });
    } catch (err) {
      handleReminderError(err, req, res);
    }
  };

  markAsRead = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const id = String(req.params.id ?? '');
      const reminder = await this.reminderService.markAsRead(id, req.user.phone);
      res.status(200).json({ reminder, requestId: req.requestId });
    } catch (err) {
      handleReminderError(err, req, res);
    }
  };
}
