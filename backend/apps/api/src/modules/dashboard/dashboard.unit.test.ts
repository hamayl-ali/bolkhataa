import { describe, expect, it, vi } from 'vitest';
import { logger } from '../../config/logger.js';
import {
  CacheService,
  dashboardSummaryKey,
  InMemoryCacheClient,
  type CacheClient,
} from '../../core/redis.js';

describe('CacheService & Redis graceful degradation (unit)', () => {
  it('builds tenant-scoped dashboard summary cache keys', () => {
    expect(dashboardSummaryKey('tenant-42')).toBe('dashboard:summary:tenant-42');
  });

  it('stores, reads, and deletes JSON values using an injected cache client', async () => {
    const client = new InMemoryCacheClient();
    const cache = new CacheService({ client });
    const key = dashboardSummaryKey('tenant-1');

    expect(await cache.getJsonWithStatus(key)).toEqual({ value: null, status: 'miss' });

    const stored = await cache.setJson(key, { todaySales: 12500, lowStockCount: 2 }, 60);
    expect(stored).toBe(true);

    const hit = await cache.getJsonWithStatus<{ todaySales: number; lowStockCount: number }>(key);
    expect(hit).toEqual({
      value: { todaySales: 12500, lowStockCount: 2 },
      status: 'hit',
    });
    expect(await cache.getJson<{ todaySales: number }>(key)).toEqual({
      todaySales: 12500,
      lowStockCount: 2,
    });

    expect(await cache.del(key)).toBe(true);
    expect(await cache.getJson(key)).toBeNull();
  });

  it('degrades gracefully without throwing and logs warning only once when Redis errors', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);

    const failingClient: CacheClient = {
      get: vi.fn().mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6379')),
      set: vi.fn().mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6379')),
      del: vi.fn().mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6379')),
    };

    const cache = new CacheService({ client: failingClient });
    const key = dashboardSummaryKey('tenant-err');

    const getResult = await cache.getJsonWithStatus(key);
    expect(getResult).toEqual({ value: null, status: 'fallback' });

    const getJsonVal = await cache.getJson(key);
    expect(getJsonVal).toBeNull();

    const setResult = await cache.setJson(key, { hello: 'world' }, 60);
    expect(setResult).toBe(false);

    const delResult = await cache.del(key);
    expect(delResult).toBe(false);

    // Warning logged strictly once across multiple failed operations
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('no-ops cleanly when Redis is disabled', async () => {
    const cache = new CacheService({ enabled: false });
    const key = dashboardSummaryKey('tenant-disabled');

    expect(await cache.getJsonWithStatus(key)).toEqual({ value: null, status: 'fallback' });
    expect(await cache.setJson(key, { a: 1 }, 60)).toBe(false);
    expect(await cache.del(key)).toBe(false);
  });
});
