import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';

@Injectable()
export class RedisCacheService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisCacheService.name);
  private readonly client: Redis | null;
  private readonly localRateLimits = new Map<string, { count: number; resetAt: number }>();

  constructor(config: ConfigService) {
    const url = config.get<string>('REDIS_URL');
    this.client = url
      ? new Redis(url, {
          lazyConnect: true,
          connectTimeout: 1_000,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
          retryStrategy: (attempt) => Math.min(attempt * 100, 1_000),
        })
      : null;

    this.client?.on('error', (error: Error) => {
      this.logger.warn('Redis cache unavailable: ' + error.message);
    });
  }

  async get<T>(key: string): Promise<T | null> {
    if (!this.client) return null;
    try {
      if (!(await this.ensureConnected())) return null;
      const value = await this.client.get(key);
      if (value === null) return null;
      return JSON.parse(value) as T;
    } catch (error) {
      this.logger.warn('Redis cache read failed: ' + this.errorMessage(error));
      return null;
    }
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (!this.client) return;
    try {
      if (!(await this.ensureConnected())) return;
      await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    } catch (error) {
      this.logger.warn('Redis cache write failed: ' + this.errorMessage(error));
    }
  }

  async acquireRateLimit(key: string, limit: number, windowSeconds: number): Promise<boolean> {
    if (this.client) {
      try {
        if (await this.ensureConnected()) {
          const script = "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; return count";
          const count = Number(await this.client.eval(script, 1, key, String(windowSeconds)));
          return count <= limit;
        }
      } catch (error) {
        this.logger.warn('Redis rate limit check failed: ' + this.errorMessage(error));
      }
    }

    const now = Date.now();
    const current = this.localRateLimits.get(key);
    if (!current || current.resetAt <= now) {
      this.localRateLimits.set(key, { count: 1, resetAt: now + windowSeconds * 1_000 });
      return true;
    }
    current.count += 1;
    return current.count <= limit;
  }

  async onModuleDestroy(): Promise<void> {
    this.client?.disconnect();
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'Unknown Redis error';
  }

  private async ensureConnected(): Promise<boolean> {
    if (!this.client) return false;
    if (this.client.status === 'wait') await this.client.connect();
    return this.client.status === 'ready';
  }
}
