
import mongoose from 'mongoose';
import {
  CacheService,
  dashboardSummaryKey,
  type CacheLookupStatus,
} from '../../core/redis.js';
import { requireTenantId } from '../../core/tenantContext.js';

export type SalesPeriod = 'today' | 'week' | 'month';
export type BestCustomerPeriod = 'today' | 'week' | 'month' | 'all';

export interface BestCustomerSummary {
  readonly customerName: string;
  readonly customerId?: string;
  readonly totalSpent: number;
  readonly invoiceCount: number;
}

export interface DashboardSummaryData {
  readonly todaySales: number;
  readonly pendingDues: number;
  readonly unpaidInvoiceCount: number;
  readonly lowStockCount: number;
  readonly bestCustomerThisMonth: BestCustomerSummary | null;
  readonly generatedAt: string;
}

export interface DashboardSummaryResult {
  readonly data: DashboardSummaryData;
  readonly cache: CacheLookupStatus;
  readonly latencyMs: number;
}

export interface SalesSummaryResult {
  readonly period: SalesPeriod;
  readonly from: string;
  readonly to: string;
  readonly totalSales: number;
  readonly totalCollected: number;
  readonly invoiceCount: number;
  readonly paymentCount: number;
}

export interface CustomerDueEntry {
  readonly customerName: string;
  readonly customerId?: string;
  readonly pendingAmount: number;
  readonly unpaidInvoiceCount: number;
}

export interface PendingDuesResult {
  readonly totalPendingDues: number;
  readonly unpaidInvoiceCount: number;
  readonly customers: CustomerDueEntry[];
}

export interface BestCustomerResult {
  readonly period: BestCustomerPeriod;
  readonly customer: BestCustomerSummary | null;
}

export interface DashboardServiceOptions {
  readonly cacheService?: CacheService;
  readonly summaryTtlSeconds?: number;
}

const DEFAULT_SUMMARY_TTL_SECONDS = 60;

// Current invoices store `total` AFTER discount.
// Legacy invoices may store `totalAmount` BEFORE discount.
const INVOICE_NET_TOTAL_EXPR = {
  $cond: [
    { $ne: [{ $ifNull: ['$total', null] }, null] },
    '$total',
    {
      $max: [
        0,
        {
          $subtract: [
            { $ifNull: ['$totalAmount', 0] },
            { $ifNull: ['$discountAmount', 0] },
          ],
        },
      ],
    },
  ],
};

const INVOICE_PAID_EXPR = {
  $ifNull: ['$paidAmount', 0],
};

const INVOICE_DUE_EXPR = {
  $ifNull: [
    '$balanceDue',
    {
      $max: [
        0,
        {
          $subtract: [
            INVOICE_NET_TOTAL_EXPR,
            INVOICE_PAID_EXPR,
          ],
        },
      ],
    },
  ],
};

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getPeriodStart(
  period: BestCustomerPeriod,
  now: Date = new Date(),
): Date | null {
  if (period === 'all') return null;

  const start = new Date(now);
  start.setHours(0, 0, 0, 0);

  if (period === 'today') return start;

  if (period === 'week') {
    start.setDate(start.getDate() - 6);
    return start;
  }

  start.setDate(1);
  return start;
}

function getDb() {
  const db = mongoose.connection.db;
  if (!db) {
    throw new Error('MongoDB connection is not initialized');
  }
  return db;
}

export class DashboardService {
  private readonly cacheService: CacheService;
  private readonly summaryTtlSeconds: number;

  constructor(options: DashboardServiceOptions = {}) {
    this.cacheService = options.cacheService ?? new CacheService();
    this.summaryTtlSeconds =
      options.summaryTtlSeconds ?? DEFAULT_SUMMARY_TTL_SECONDS;
  }

  async getSummary(): Promise<DashboardSummaryResult> {
    const startedAt = performance.now();
    const tenantId = requireTenantId();
    const cacheKey = dashboardSummaryKey(tenantId);

    const cached =
      await this.cacheService.getJsonWithStatus<DashboardSummaryData>(
        cacheKey,
      );

    if (cached.status === 'hit' && cached.value) {
      return {
        data: cached.value,
        cache: 'hit',
        latencyMs: Number((performance.now() - startedAt).toFixed(2)),
      };
    }

    const [salesToday, dues, lowStockCount, bestCustomer] =
      await Promise.all([
        this.getSalesByPeriod('today'),
        this.getPendingDues(),
        this.countLowStockItems(tenantId),
        this.getBestCustomer('month'),
      ]);

    const data: DashboardSummaryData = {
      todaySales: salesToday.totalSales,
      pendingDues: dues.totalPendingDues,
      unpaidInvoiceCount: dues.unpaidInvoiceCount,
      lowStockCount,
      bestCustomerThisMonth: bestCustomer.customer,
      generatedAt: new Date().toISOString(),
    };

    if (cached.status !== 'fallback') {
      await this.cacheService.setJson(
        cacheKey,
        data,
        this.summaryTtlSeconds,
      );
    }

    return {
      data,
      cache: cached.status === 'fallback' ? 'fallback' : 'miss',
      latencyMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }

  async invalidateSummary(tenantId?: string): Promise<void> {
    const resolvedTenantId = tenantId ?? requireTenantId();
    await this.cacheService.del(dashboardSummaryKey(resolvedTenantId));
  }

  async getSalesByPeriod(
    period: SalesPeriod,
  ): Promise<SalesSummaryResult> {
    const tenantId = requireTenantId();
    const now = new Date();
    const from = getPeriodStart(period, now) ?? new Date(0);
    const db = getDb();

    const [invoiceAgg, paymentAgg] = await Promise.all([
      db.collection('invoices')
        .aggregate<{ totalSales: number; invoiceCount: number }>([
          {
            $match: {
              tenantId,
              createdAt: { $gte: from, $lte: now },
              status: { $ne: 'cancelled' },
            },
          },
          {
            $group: {
              _id: null,
              totalSales: { $sum: INVOICE_NET_TOTAL_EXPR },
              invoiceCount: { $sum: 1 },
            },
          },
        ])
        .toArray(),

      db.collection('payments')
        .aggregate<{ totalCollected: number; paymentCount: number }>([
          {
            $match: {
              tenantId,
              createdAt: { $gte: from, $lte: now },
            },
          },
          {
            $group: {
              _id: null,
              totalCollected: {
                $sum: { $ifNull: ['$amount', 0] },
              },
              paymentCount: { $sum: 1 },
            },
          },
        ])
        .toArray(),
    ]);

    return {
      period,
      from: from.toISOString(),
      to: now.toISOString(),
      totalSales: invoiceAgg[0]?.totalSales ?? 0,
      totalCollected: paymentAgg[0]?.totalCollected ?? 0,
      invoiceCount: invoiceAgg[0]?.invoiceCount ?? 0,
      paymentCount: paymentAgg[0]?.paymentCount ?? 0,
    };
  }

  async getPendingDues(
    customerName?: string,
  ): Promise<PendingDuesResult> {
    const tenantId = requireTenantId();
    const db = getDb();

    const matchStage: Record<string, unknown> = {
      tenantId,
      status: { $in: ['unpaid', 'partly_paid', 'partial'] },
    };

    const trimmedCustomer = customerName?.trim();

    if (trimmedCustomer) {
      matchStage.customerName = new RegExp(
        escapeRegex(trimmedCustomer),
        'i',
      );
    }

    const grouped = await db.collection('invoices')
      .aggregate<{
        _id: string;
        customerId?: unknown;
        pendingAmount: number;
        unpaidInvoiceCount: number;
      }>([
        { $match: matchStage },
        {
          $addFields: {
            computedDue: INVOICE_DUE_EXPR,
          },
        },
        {
          $match: {
            computedDue: { $gt: 0 },
          },
        },
        {
          $group: {
            _id: {
              $ifNull: ['$customerName', 'Unknown Customer'],
            },
            customerId: { $first: '$customerId' },
            pendingAmount: { $sum: '$computedDue' },
            unpaidInvoiceCount: { $sum: 1 },
          },
        },
        { $sort: { pendingAmount: -1, _id: 1 } },
      ])
      .toArray();

    const customers: CustomerDueEntry[] = grouped.map((row) => ({
      customerName: row._id,
      ...(row.customerId
        ? { customerId: String(row.customerId) }
        : {}),
      pendingAmount: row.pendingAmount,
      unpaidInvoiceCount: row.unpaidInvoiceCount,
    }));

    return {
      totalPendingDues: customers.reduce(
        (sum, item) => sum + item.pendingAmount,
        0,
      ),
      unpaidInvoiceCount: customers.reduce(
        (sum, item) => sum + item.unpaidInvoiceCount,
        0,
      ),
      customers,
    };
  }

  async getBestCustomer(
    period: BestCustomerPeriod = 'month',
  ): Promise<BestCustomerResult> {
    const tenantId = requireTenantId();
    const db = getDb();
    const from = getPeriodStart(period);

    const matchStage: Record<string, unknown> = {
      tenantId,
      status: { $ne: 'cancelled' },
    };

    if (from) {
      matchStage.createdAt = { $gte: from };
    }

    const rows = await db.collection('invoices')
      .aggregate<{
        _id: string;
        customerId?: unknown;
        totalSpent: number;
        invoiceCount: number;
      }>([
        { $match: matchStage },
        {
          $group: {
            _id: {
              $ifNull: ['$customerName', 'Unknown Customer'],
            },
            customerId: { $first: '$customerId' },
            totalSpent: { $sum: INVOICE_NET_TOTAL_EXPR },
            invoiceCount: { $sum: 1 },
          },
        },
        { $sort: { totalSpent: -1, invoiceCount: -1, _id: 1 } },
        { $limit: 1 },
      ])
      .toArray();

    const top = rows[0];

    return {
      period,
      customer: top
        ? {
            customerName: top._id,
            ...(top.customerId
              ? { customerId: String(top.customerId) }
              : {}),
            totalSpent: top.totalSpent,
            invoiceCount: top.invoiceCount,
          }
        : null,
    };
  }

  private async countLowStockItems(
    tenantId: string,
  ): Promise<number> {
    const db = getDb();

    return db.collection('stockitems').countDocuments({
      tenantId,
      $expr: {
        $lte: [
          '$quantity',
          { $ifNull: ['$lowStockThreshold', 5] },
        ],
      },
    });
  }
}
