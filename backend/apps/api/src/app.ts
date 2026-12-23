import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { SUPPORTED_LANGUAGES } from '@bolkhata/shared';
import { loadEnv, type AppEnv } from './config/env.js';
import { logger } from './config/logger.js';
import { requestIdMiddleware } from './core/middleware/requestId.js';
import { CacheService } from './core/redis.js';
import { ActionExecutionError, ActionExecutorService } from './modules/actions/action-executor.service.js';
import { createAuditRouter } from './modules/audit/audit.routes.js';
import { AuditService } from './modules/audit/audit.service.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createCustomerRouter } from './modules/customers/customer.routes.js';
import { CustomerService } from './modules/customers/customer.service.js';
import { createDashboardRouter } from './modules/dashboard/dashboard.routes.js';
import { DashboardService } from './modules/dashboard/dashboard.service.js';
import { createInvoiceRouter } from './modules/invoices/invoice.routes.js';
import { InvoiceService } from './modules/invoices/invoice.service.js';
import { createPaymentRouter } from './modules/payments/payment.routes.js';
import { PaymentService } from './modules/payments/payment.service.js';
import { createReminderRouter } from './modules/reminders/reminder.routes.js';
import { ReminderService } from './modules/reminders/reminder.service.js';
import { createStockRouter } from './modules/stock/stock.routes.js';
import { StockService } from './modules/stock/stock.service.js';
import { createVoiceRouter } from './modules/voice/voice.routes.js';
import { VoiceService, type VoiceEventPublisher } from './modules/voice/voice.service.js';
import type { RealtimeEmitter } from './realtime/socket.js';

export interface CreateAppOptions {
  readonly cacheService?: CacheService;
  readonly realtime?: RealtimeEmitter;
  readonly voicePublisher?: VoiceEventPublisher;
}

export function createApp(env: AppEnv = loadEnv(), options: CreateAppOptions = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(
    cors({
      origin: env.WEB_URL,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(requestIdMiddleware);

  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      logger.info({
        requestId: req.requestId,
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs: Date.now() - start,
      });
    });
    next();
  });

  // Shared domain services wired together cleanly
  const cacheService = options.cacheService ?? new CacheService({ enabled: false });
  const customerService = new CustomerService();
  const invoiceService = new InvoiceService();
  const dashboardService = new DashboardService({ cacheService });
  const paymentService = new PaymentService(
    () => dashboardService.invalidateSummary(),
  );
  const stockService = new StockService(cacheService);
  const auditService = new AuditService();
  const reminderService = new ReminderService(customerService, async (reminder) => {
    options.realtime?.emitCustomerNotification(reminder.customerPhone, {
      type: 'reminder',
      message: reminder.message,
      data: {
        reminderId: reminder.id,
        amount: reminder.amount,
      },
      timestamp: reminder.createdAt.toISOString(),
    });
  });

  const actionExecutor = new ActionExecutorService({
    resolveCustomerByName: async (name) => {
      const res = await customerService.resolveByName(name);
      if (res.status === 'exact') {
        return [{ id: res.customer.id, name: res.customer.name, phone: res.customer.phone }];
      }
      if (res.status === 'ambiguous') {
        return res.candidates.map((c) => ({ id: c.id, name: c.name, phone: c.phone }));
      }
      return [];
    },
    addCustomer: async (action) => customerService.createCustomer(action),
    createInvoice: async (action, ctx) => {
      let customer = ctx.selectedCustomerId
        ? await customerService.getCustomerById(ctx.selectedCustomerId)
        : null;

      if (!customer) {
        const lookup = await customerService.resolveByName(action.customerName);
        if (lookup.status === 'exact') {
          customer = lookup.customer;
        } else if (lookup.status === 'not_found') {
          const placeholderPhone = `0300${String(Date.now()).slice(-7)}`;
          customer = await customerService.createCustomer({
            name: action.customerName,
            phone: placeholderPhone,
            notes: 'Auto-created from voice invoice command',
          });
        } else {
          throw new ActionExecutionError(
            409,
            'CUSTOMER_AMBIGUOUS',
            `Multiple customers match "${action.customerName}". Please select one.`,
          );
        }
      }

      const invoice = await invoiceService.createInvoice({
        customerId: customer.id,
        customerName: customer.name,
        customerPhone: customer.phone,
        items: action.items.map((i) => ({
          name: i.name,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
        })),
        notes: action.notes,
      });

      await dashboardService.invalidateSummary(ctx.tenantId);
      options.realtime?.emitCustomerNotification(customer.phone, {
        type: 'invoice_created',
        message: `New invoice ${invoice.invoiceNumber} for Rs. ${invoice.total}`,
        data: { invoiceNumber: invoice.invoiceNumber, total: invoice.total },
      });
      return invoice;
    },
    recordPayment: async (action, ctx) => {
      const resolved = ctx.selectedCustomerId
        ? { status: 'exact' as const, customer: await customerService.getCustomerById(ctx.selectedCustomerId) }
        : await customerService.resolveByName(action.customerName);

      if (resolved.status !== 'exact' || !resolved.customer) {
        throw new ActionExecutionError(
          404,
          'CUSTOMER_NOT_FOUND',
          `Customer "${action.customerName}" not found. Create an invoice or add the customer first.`,
        );
      }

      const payment = await paymentService.recordPayment({
        customerId: resolved.customer.id,
        amount: action.amount,
      });
      await dashboardService.invalidateSummary(ctx.tenantId);
      options.realtime?.emitCustomerNotification(resolved.customer.phone, {
        type: 'payment_recorded',
        message: `Payment of Rs. ${action.amount} recorded`,
        data: { amount: action.amount },
      });
      return payment;
    },
    applyDiscount: async (action, ctx) => {
      const resolved = ctx.selectedCustomerId
        ? { status: 'exact' as const, customer: await customerService.getCustomerById(ctx.selectedCustomerId) }
        : await customerService.resolveByName(action.customerName);

      if (resolved.status !== 'exact' || !resolved.customer) {
        throw new ActionExecutionError(
          404,
          'CUSTOMER_NOT_FOUND',
          `Customer "${action.customerName}" not found.`,
        );
      }

      const latest = await invoiceService.findLatestOpenInvoiceByCustomer(resolved.customer.id);
      if (!latest) {
        throw new ActionExecutionError(
          404,
          'NO_OPEN_INVOICE',
          `No open invoice found for "${resolved.customer.name}".`,
        );
      }

      const updated = await invoiceService.applyDiscount(latest.id, action.amount);
      await dashboardService.invalidateSummary(ctx.tenantId);
      return updated;
    },
    upsertStock: async (action) => stockService.upsertStock(action),
    sendReminder: async (action, ctx) => {
      const resolved = ctx.selectedCustomerId
        ? { status: 'exact' as const, customer: await customerService.getCustomerById(ctx.selectedCustomerId) }
        : await customerService.resolveByName(action.customerName);

      if (resolved.status !== 'exact' || !resolved.customer) {
        throw new ActionExecutionError(
          404,
          'CUSTOMER_NOT_FOUND',
          `Customer "${action.customerName}" not found.`,
        );
      }

      return reminderService.sendReminder({
        customerId: resolved.customer.id,
        message: action.message ?? 'Please clear your pending payment at your earliest convenience.',
      });
    },
    querySalesSummary: async (action) => dashboardService.getSalesByPeriod(action.period),
    queryPendingDues: async (action) => dashboardService.getPendingDues(action.customerName),
    queryBestCustomer: async (action) => dashboardService.getBestCustomer(action.period),
    queryStockStatus: async (action) => stockService.getStockStatus(action.itemName),
  });

  const voiceService = new VoiceService({
    aiMode: env.AI_MODE,
    actionExecutor,
    auditService,
    realtime: options.realtime,
    publisher: options.voicePublisher,
  });

  app.get('/health', (req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'bolkhata-api',
      requestId: req.requestId,
      supportedLanguages: SUPPORTED_LANGUAGES.map((l) => l.code),
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api/auth', createAuthRouter());
  app.use('/api/customers', createCustomerRouter({ customerService }));
  app.use('/api/reminders', createReminderRouter({ reminderService }));
  app.use('/api/invoices', createInvoiceRouter({ invoiceService }));
  app.use('/api/payments', createPaymentRouter({ paymentService }));
  app.use('/api/stock', createStockRouter({ stockService }));
  app.use('/api/dashboard', createDashboardRouter({ dashboardService }));
  app.use('/api/voice', createVoiceRouter({ voiceService }));
  app.use('/api/audit', createAuditRouter({ auditService }));

  return app;
}
