import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import { TenantError } from '../tenant/tenant.service.js';
import { INVOICE_STATUSES } from './invoice.model.js';
import { InvoiceError, InvoiceService } from './invoice.service.js';

const PositiveMoney = z.number().finite().positive().max(100_000_000);
const NonNegativeMoney = z.number().finite().min(0).max(100_000_000);

const InvoiceItemInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  quantity: z.number().finite().positive().max(1_000_000).default(1),
  unitPrice: NonNegativeMoney,
});

const CreateInvoiceSchema = z.object({
  customerId: z.string().trim().min(1),
  customerName: z.string().trim().min(1).max(120),
  customerPhone: z.string().trim().min(10).max(20),
  items: z.array(InvoiceItemInputSchema).min(1),
  discount: NonNegativeMoney.optional(),
  notes: z.string().trim().max(500).optional(),
  issuedAt: z.coerce.date().optional(),
});

const ListInvoicesQuerySchema = z.object({
  status: z.enum(INVOICE_STATUSES).optional(),
  customerId: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const PortalListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const ApplyDiscountSchema = z.object({
  amount: PositiveMoney,
});

function handleInvoiceError(err: unknown, req: Request, res: Response): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      requestId: req.requestId,
    });
    return;
  }

  if (err instanceof InvoiceError || err instanceof TenantError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      requestId: req.requestId,
    });
    return;
  }

  logger.error({ err, requestId: req.requestId }, 'Unhandled invoice controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class InvoiceController {
  constructor(private readonly invoiceService: InvoiceService = new InvoiceService()) {}

  listInvoices = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = ListInvoicesQuerySchema.parse(req.query);
      const result = await this.invoiceService.listInvoices({
        status: query.status,
        customerId: query.customerId,
        limit: query.limit,
        offset: query.offset,
      });

      res.status(200).json({
        invoices: result.items,
        limit: result.limit,
        offset: result.offset,
        requestId: req.requestId,
      });
    } catch (err) {
      handleInvoiceError(err, req, res);
    }
  };

  createInvoice = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = CreateInvoiceSchema.parse(req.body);
      const invoice = await this.invoiceService.createInvoice({
        customerId: body.customerId,
        customerName: body.customerName,
        customerPhone: body.customerPhone,
        items: body.items,
        discount: body.discount,
        notes: body.notes,
        issuedAt: body.issuedAt,
      });

      res.status(201).json({
        invoice,
        requestId: req.requestId,
      });
    } catch (err) {
      handleInvoiceError(err, req, res);
    }
  };

  getInvoiceById = async (req: Request, res: Response): Promise<void> => {
    try {
      const id = String(req.params.id ?? '');
      const invoice = await this.invoiceService.getInvoiceById(id);
      if (!invoice) {
        res.status(404).json({
          error: 'Invoice not found',
          code: 'INVOICE_NOT_FOUND',
          requestId: req.requestId,
        });
        return;
      }

      res.status(200).json({
        invoice,
        requestId: req.requestId,
      });
    } catch (err) {
      handleInvoiceError(err, req, res);
    }
  };

  applyDiscount = async (req: Request, res: Response): Promise<void> => {
    try {
      const id = String(req.params.id ?? '');
      const body = ApplyDiscountSchema.parse(req.body);
      const invoice = await this.invoiceService.applyDiscount(id, body.amount);

      res.status(200).json({
        invoice,
        requestId: req.requestId,
      });
    } catch (err) {
      handleInvoiceError(err, req, res);
    }
  };

  listCustomerPortalInvoices = async (req: Request, res: Response): Promise<void> => {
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
      const invoices = await this.invoiceService.listCustomerPortalInvoices(req.user.phone, {
        limit: query.limit,
        offset: query.offset,
      });

      res.status(200).json({
        invoices,
        requestId: req.requestId,
      });
    } catch (err) {
      handleInvoiceError(err, req, res);
    }
  };
}
