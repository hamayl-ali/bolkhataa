import { Redis } from 'ioredis';
import { logger } from '../config/logger.js';

export function dashboardSummaryKey(tenantId: string): string {
  return `dashboard:summary:${tenantId}`;
}

export interface CacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface CacheServiceOptions {
  readonly redisUrl?: string;
  readonly client?: CacheClient | null;
  readonly enabled?: boolean;
  readonly connectTimeoutMs?: number;
}

export type CacheLookupStatus = 'hit' | 'miss' | 'fallback';

export interface CacheLookupResult<T> {
  readonly value: T | null;
  readonly status: CacheLookupStatus;
}

interface MemoryEntry {
  readonly value: string;
  readonly expiresAt: number;
}

/**
 * Lightweight in-memory CacheClient implementation for unit tests and local benchmarks.
 */
export class InMemoryCacheClient implements CacheClient {
  private readonly store = new Map<string, MemoryEntry>();

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, _mode: 'EX', ttlSeconds: number): Promise<'OK'> {
    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  clear(): void {
    this.store.clear();
  }
}

/**
 * Redis cache wrapper with strict graceful degradation.
 * If Redis is down, unreachable, disabled, or throws an error, logs a warning once
 * and returns null / no-ops without throwing so callers seamlessly fall back to MongoDB.
 */
export class CacheService {
  private readonly redisUrl: string;
  private readonly enabled: boolean;
  private readonly connectTimeoutMs: number;
  private client: CacheClient | null;
  private readonly ownsClient: boolean;
  private hasLoggedWarning = false;

  constructor(options: CacheServiceOptions = {}) {
    this.redisUrl = options.redisUrl ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
    this.enabled = options.enabled ?? process.env.REDIS_DISABLED !== 'true';
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;

    if (options.client !== undefined) {
      this.client = options.client;
      this.ownsClient = false;
    } else {
      this.client = null;
      this.ownsClient = true;
    }
  }

  private logWarningOnce(operation: string, err?: unknown): void {
    if (this.hasLoggedWarning) {
      return;
    }
    this.hasLoggedWarning = true;
    logger.warn(
      {
        operation,
        error: err instanceof Error ? err.message : err ? String(err) : 'Redis disabled',
      },
      'Redis unavailable; falling back to MongoDB without failing requests',
    );
  }

  private getClient(): CacheClient | null {
    if (!this.enabled) {
      this.logWarningOnce('init');
      return null;
    }

    if (this.client) {
      return this.client;
    }

    if (!this.ownsClient) {
      this.logWarningOnce('init');
      return null;
    }

    const redis = new Redis(this.redisUrl, {
      maxRetriesPerRequest: 1,
      connectTimeout: this.connectTimeoutMs,
      retryStrategy: (times) => (times > 2 ? null : times * 200),
    });

    redis.on('error', (err) => {
      this.logWarningOnce('connection', err);
    });

    this.client = redis;
    return this.client;
  }

  async getJsonWithStatus<T>(key: string): Promise<CacheLookupResult<T>> {
    const client = this.getClient();
    if (!client) {
      return { value: null, status: 'fallback' };
    }

    try {
      const raw = await client.get(key);
      if (raw === null) {
        return { value: null, status: 'miss' };
      }
      return { value: JSON.parse(raw) as T, status: 'hit' };
    } catch (err) {
      this.logWarningOnce('getJson', err);
      return { value: null, status: 'fallback' };
    }
  }

  async getJson<T>(key: string): Promise<T | null> {
    const result = await this.getJsonWithStatus<T>(key);
    return result.value;
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
    const client = this.getClient();
    if (!client) {
      return false;
    }

    try {
      const serialized = JSON.stringify(value);
      const ttl = Math.max(1, Math.floor(ttlSeconds));
      await client.set(key, serialized, 'EX', ttl);
      return true;
    } catch (err) {
      this.logWarningOnce('setJson', err);
      return false;
    }
  }

  async del(key: string): Promise<boolean> {
    const client = this.getClient();
    if (!client) {
      return false;
    }

    try {
      await client.del(key);
      return true;
    } catch (err) {
      this.logWarningOnce('del', err);
      return false;
    }
  }

  async close(): Promise<void> {
    if (!this.client || !this.ownsClient) {
      return;
    }

    const client = this.client;
    this.client = null;
    try {
      if (client.quit) {
        await client.quit();
      } else if (client.disconnect) {
        client.disconnect();
      }
    } catch {
      client.disconnect?.();
    }
  }
}
