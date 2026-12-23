import type { Request, Response } from 'express';
import { z, ZodError } from 'zod';
import { logger } from '../../config/logger.js';
import {
  TenantContextMismatchError,
  TenantContextMissingError,
} from '../../core/tenantContext.js';
import { TenantError } from '../tenant/tenant.service.js';
import { CustomerError, CustomerService } from './customer.service.js';

const CreateCustomerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(10).max(20),
  notes: z.string().trim().max(500).optional(),
});

const ListCustomersQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
});

const ResolveCustomerQuerySchema = z.object({
  name: z.string().trim().min(1).max(120),
});

function handleCustomerError(err: unknown, req: Request, res: Response): void {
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
    err instanceof CustomerError ||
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

  logger.error({ err, requestId: req.requestId }, 'Unhandled customer controller error');
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: req.requestId,
  });
}

export class CustomerController {
  constructor(private readonly customerService: CustomerService = new CustomerService()) {}

  listCustomers = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = ListCustomersQuerySchema.parse(req.query);
      const customers = await this.customerService.listCustomers(query.search);
      res.status(200).json({ customers, requestId: req.requestId });
    } catch (err) {
      handleCustomerError(err, req, res);
    }
  };

  createCustomer = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = CreateCustomerSchema.parse(req.body);
      const customer = await this.customerService.createCustomer(body);
      res.status(201).json({ customer, requestId: req.requestId });
    } catch (err) {
      handleCustomerError(err, req, res);
    }
  };

  resolveByName = async (req: Request, res: Response): Promise<void> => {
    try {
      const query = ResolveCustomerQuerySchema.parse(req.query);
      const result = await this.customerService.resolveByName(query.name);
      res.status(200).json({ ...result, requestId: req.requestId });
    } catch (err) {
      handleCustomerError(err, req, res);
    }
  };

  getCustomerById = async (req: Request, res: Response): Promise<void> => {
    try {
      const id = String(req.params.id ?? '');
      const customer = await this.customerService.getCustomerById(id);
      if (!customer) {
        res.status(404).json({
          error: 'Customer not found',
          code: 'CUSTOMER_NOT_FOUND',
          requestId: req.requestId,
        });
        return;
      }

      res.status(200).json({ customer, requestId: req.requestId });
    } catch (err) {
      handleCustomerError(err, req, res);
    }
  };

  portalMe = async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.user) {
        res.status(401).json({
          error: 'Authentication required',
          code: 'UNAUTHORIZED',
          requestId: req.requestId,
        });
        return;
      }

      const businesses = await this.customerService.findCustomerRecordsByPhone(req.user.phone);
      res.status(200).json({ businesses, requestId: req.requestId });
    } catch (err) {
      handleCustomerError(err, req, res);
    }
  };
}
