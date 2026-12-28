import Redis from 'ioredis';
import { getRedisEnv } from '../env.ts';

let redisConnection: Redis | undefined;

export function getRedisConnection(): Redis {
  if (!redisConnection) {
    const { REDIS_URL } = getRedisEnv();
    redisConnection = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
    });
  }
  return redisConnection;
}

// Producers must fail visibly when Redis cannot mirror the durable DB schedule.
// A blocking BullMQ worker has different connection requirements; keep its
// singleton and unlimited blocking retries separate from every producer.
export function createPublicationProducerConnection(): Redis {
  const { REDIS_URL } = getRedisEnv();
  const producerOptions = {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy: () => null,
    autoResendUnfulfilledCommands: false,
    autoResubscribe: false,
    connectTimeout: 1_000,
    commandTimeout: 1_000,
    disconnectTimeout: 100,
    maxLoadingRetryTime: 100,
    enableReadyCheck: true,
    enableAutoPipelining: false,
    reconnectOnError: null,
  } satisfies import('ioredis').RedisOptions;
  // ioredis 5.11.1 parses constructor arguments with first-value-wins defaults.
  // URL query options must not override finite producer limits. The runtime
  // accepts options followed by URL although its TS overload omits that order.
  const connection = Reflect.construct(Redis, [producerOptions, REDIS_URL]) as Redis;
  // BullMQ reports command failures via the bounded operation. Keep driver
  // errors (possibly containing private connection details) out of late logs.
  connection.on('error', () => undefined);
  return connection;
}

export async function closeRedisConnection(): Promise<void> {
  const connection = redisConnection;
  redisConnection = undefined;
  if (!connection) return;
  if (connection.status === 'end') return;
  try {
    await connection.quit();
  } catch {
    connection.disconnect();
  }
}
