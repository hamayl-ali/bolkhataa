import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import { TenantError } from '../tenant/tenant.service.js';
import { PAYMENT_METHODS } from './payment.model.js';
import { PaymentError, PaymentService } from './payment.service.js';

const RecordPaymentSchema = z
  .object({
    invoiceId: z.string().trim().min(1).optional(),
    customerId: z.string().trim().min(1).optional(),
    amount: z.number().finite().positive().max(100_000_000),
    method: z.enum(PAYMENT_METHODS).optional(),
    recordedAt: z.coerce.date().optional(),
  })
  .refine((data) => Boolean(data.invoiceId || data.customerId), {
    message: 'Either invoiceId or customerId must be provided',
    path: ['invoiceId'],
  });

const ListPaymentsQuerySchema = z.object({
  customerId: z.string().trim().min(1).optional(),
  invoiceId: z.string().trim().min(1).optional(),
  method: z.enum(PAYMENT_METHODS).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const PortalListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

function handlePaymentError(err: unknown, req: Request, res: Response): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      requestId: req.requestId,
    });
    return;
  }

  if (err instanceof PaymentError || err instanceof TenantError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      requestId: req.requestId,
    });
    return;
  }

  logger.error({ err, requestId: req.requestId }, 'Unhandled payment controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class PaymentController {
  constructor(private readonly paymentService: PaymentService = new PaymentService()) {}

  recordPayment = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = RecordPaymentSchema.parse(req.body);
      const result = await this.paymentService.recordPayment({
        invoiceId: body.invoiceId,
        customerId: body.customerId,
        amount: body.amount,
        method: body.method,
        recordedAt: body.recordedAt,
      });

      res.status(201).json({
        payment: result.payment,
        invoice: result.invoice,
        requestId: req.requestId,
      });
    } catch (err) {
      handlePaymentError(err, req, res);
    }
  };

  listPayments = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = ListPaymentsQuerySchema.parse(req.query);
      const result = await this.paymentService.listPayments({
        customerId: query.customerId,
        invoiceId: query.invoiceId,
        method: query.method,
        limit: query.limit,
        offset: query.offset,
      });

      res.status(200).json({
        payments: result.items,
        limit: result.limit,
        offset: result.offset,
        requestId: req.requestId,
      });
    } catch (err) {
      handlePaymentError(err, req, res);
    }
  };

  listCustomerPortalPayments = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const query = PortalListQuerySchema.parse(req.query);
      const payments = await this.paymentService.listCustomerPortalPayments(req.user.phone, {
        limit: query.limit,
        offset: query.offset,
      });

      res.status(200).json({
        payments,
        requestId: req.requestId,
      });
    } catch (err) {
      handlePaymentError(err, req, res);
    }
  };
}
