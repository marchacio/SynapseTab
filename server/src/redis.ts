import Redis, { Redis as RedisClient } from 'ioredis';
import { SyncPayload, BackupRecord, BackupMetadata, BackupConfig } from './types.js';
import { config } from './config.js';

let client: RedisClient | null = null;

export function createRedisClient(url: string, customClient?: RedisClient): RedisClient {
  if (customClient) {
    client = customClient;
    return client;
  }

  // Handle ESM / CJS interop for ioredis constructor
  const RedisCtor: any = (Redis as any).default || Redis;

  const newClient: RedisClient = new RedisCtor(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: true,
    retryStrategy(times: number) {
      const delay = Math.min(times * 100, 3000);
      return delay;
    },
  });

  newClient.on('error', (err: Error) => {
    // Log Redis errors without crashing server immediately
    console.error('[Redis Client Error]', err.message);
  });

  client = newClient;
  return client;
}

export function getRedisClient(): RedisClient {
  if (!client) {
    throw new Error('Redis client not initialized. Call createRedisClient first.');
  }
  return client;
}

export function setRedisClient(customClient: RedisClient): void {
  client = customClient;
}

export function getWorkspaceRedisKey(userId: string): string {
  return `tabvortex:workspaces:${userId}`;
}

export function getBackupIndexKey(userId: string): string {
  return `tabvortex:backups:index:${userId}`;
}

export function getBackupMetaKey(userId: string): string {
  return `tabvortex:backups:meta:${userId}`;
}

export function getBackupDataKey(userId: string, backupId: string): string {
  return `tabvortex:backup:${userId}:${backupId}`;
}

export function getBackupConfigKey(userId: string): string {
  return `tabvortex:backup:config:${userId}`;
}

export function getUsersSetKey(): string {
  return `tabvortex:users`;
}

export async function saveWorkspaceSnapshot(
  userId: string,
  payload: SyncPayload
): Promise<void> {
  const redis = getRedisClient();
  const key = getWorkspaceRedisKey(userId);
  const pipeline = redis.pipeline();
  pipeline.set(key, JSON.stringify(payload));
  pipeline.sadd(getUsersSetKey(), userId);
  await pipeline.exec();
}

export async function getWorkspaceSnapshot(
  userId: string
): Promise<SyncPayload | null> {
  const redis = getRedisClient();
  const key = getWorkspaceRedisKey(userId);
  const data = await redis.get(key);
  if (!data) {
    return null;
  }
  try {
    return JSON.parse(data) as SyncPayload;
  } catch (err) {
    console.warn(`[Redis] Corrupted workspace snapshot for user ${userId}:`, err);
    return null;
  }
}

export async function deleteWorkspaceSnapshot(
  userId: string
): Promise<boolean> {
  const redis = getRedisClient();
  const key = getWorkspaceRedisKey(userId);
  const deleted = await redis.del(key);
  return deleted > 0;
}

export async function saveBackup(
  userId: string,
  record: BackupRecord,
  maxCopies: number = config.backupRetentionCopies
): Promise<void> {
  const redis = getRedisClient();
  const dataKey = getBackupDataKey(userId, record.id);
  const indexKey = getBackupIndexKey(userId);
  const metaKey = getBackupMetaKey(userId);

  const serialized = JSON.stringify(record);
  const sizeBytes = record.size_bytes ?? Buffer.byteLength(serialized, 'utf8');
  const metadata: BackupMetadata = {
    id: record.id,
    timestamp: record.timestamp,
    reason: record.reason,
    workspaces_count: record.workspaces_count,
    tabs_count: record.tabs_count,
    client_id: record.client_id,
    size_bytes: sizeBytes,
  };

  const pipeline = redis.pipeline();
  pipeline.set(dataKey, serialized);
  pipeline.zadd(indexKey, record.timestamp, record.id);
  pipeline.hset(metaKey, record.id, JSON.stringify(metadata));
  pipeline.sadd(getUsersSetKey(), userId);
  pipeline.zcard(indexKey);
  const results = await pipeline.exec();

  // Retention pruning
  const totalCount = Number(results?.[4]?.[1] ?? 0);
  if (totalCount > maxCopies) {
    const removeCount = totalCount - maxCopies;
    const oldBackupIds = await redis.zrange(indexKey, 0, removeCount - 1);
    if (oldBackupIds.length > 0) {
      const oldKeys = oldBackupIds.map((oldId) => getBackupDataKey(userId, oldId));
      const prunePipeline = redis.pipeline();
      prunePipeline.del(...oldKeys);
      prunePipeline.zrem(indexKey, ...oldBackupIds);
      prunePipeline.hdel(metaKey, ...oldBackupIds);
      await prunePipeline.exec();
    }
  }
}

export async function listBackups(userId: string): Promise<BackupMetadata[]> {
  const redis = getRedisClient();
  const indexKey = getBackupIndexKey(userId);
  const metaKey = getBackupMetaKey(userId);
  const backupIds = await redis.zrevrange(indexKey, 0, -1);

  if (!backupIds || backupIds.length === 0) {
    return [];
  }

  const metaValues = await redis.hmget(metaKey, ...backupIds);
  const parsedMetaByIndex = new Array<BackupMetadata | null>(backupIds.length).fill(null);
  const missingIndices: number[] = [];

  for (let i = 0; i < backupIds.length; i++) {
    const rawMeta = metaValues[i];
    if (rawMeta) {
      try {
        parsedMetaByIndex[i] = JSON.parse(rawMeta) as BackupMetadata;
        continue;
      } catch {
        // Fallback to parsing full record if metadata JSON is corrupted
      }
    }
    missingIndices.push(i);
  }

  // Fallback for legacy backups (<= 1.5.x) not yet stored in metaKey hash
  if (missingIndices.length > 0) {
    const missingKeys = missingIndices.map((idx) => getBackupDataKey(userId, backupIds[idx]));
    const fallbackValues = await redis.mget(...missingKeys);
    for (let j = 0; j < missingIndices.length; j++) {
      const idx = missingIndices[j];
      const raw = fallbackValues[j];
      if (!raw) {
        continue;
      }
      try {
        const record = JSON.parse(raw) as BackupRecord;
        parsedMetaByIndex[idx] = {
          id: record.id,
          timestamp: record.timestamp,
          reason: record.reason,
          workspaces_count: record.workspaces_count,
          tabs_count: record.tabs_count,
          client_id: record.client_id,
          size_bytes: record.size_bytes ?? Buffer.byteLength(raw, 'utf8'),
        };
      } catch {
        // Skip malformed records
      }
    }
  }

  return parsedMetaByIndex.filter((item): item is BackupMetadata => item !== null);
}

export async function getLatestBackupTimestamp(userId: string): Promise<number> {
  const redis = getRedisClient();
  const indexKey = getBackupIndexKey(userId);
  const result = await redis.zrevrange(indexKey, 0, 0, 'WITHSCORES');
  if (!result || result.length < 2) {
    return 0;
  }
  const score = Number(result[1]);
  return Number.isFinite(score) ? score : 0;
}

export async function getBackup(
  userId: string,
  backupId: string
): Promise<BackupRecord | null> {
  const redis = getRedisClient();
  const raw = await redis.get(getBackupDataKey(userId, backupId));
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as BackupRecord;
  } catch (err) {
    console.warn(`[Redis] Corrupted backup record ${backupId} for user ${userId}:`, err);
    return null;
  }
}

export async function deleteBackup(
  userId: string,
  backupId: string
): Promise<boolean> {
  const redis = getRedisClient();
  const indexKey = getBackupIndexKey(userId);
  const dataKey = getBackupDataKey(userId, backupId);
  const metaKey = getBackupMetaKey(userId);

  const pipeline = redis.pipeline();
  pipeline.zrem(indexKey, backupId);
  pipeline.del(dataKey);
  pipeline.hdel(metaKey, backupId);
  const results = await pipeline.exec();

  const removedFromIndex = Number(results?.[0]?.[1] ?? 0);
  const removedData = Number(results?.[1]?.[1] ?? 0);

  return removedFromIndex > 0 || removedData > 0;
}

export async function getBackupConfig(userId: string): Promise<BackupConfig> {
  const redis = getRedisClient();
  const raw = await redis.get(getBackupConfigKey(userId));
  if (!raw) {
    return {
      interval: config.backupInterval,
      retentionCopies: config.backupRetentionCopies,
    };
  }
  try {
    return JSON.parse(raw) as BackupConfig;
  } catch {
    return {
      interval: config.backupInterval,
      retentionCopies: config.backupRetentionCopies,
    };
  }
}

export async function setBackupConfig(
  userId: string,
  backupConfig: BackupConfig
): Promise<void> {
  const redis = getRedisClient();
  const pipeline = redis.pipeline();
  pipeline.set(getBackupConfigKey(userId), JSON.stringify(backupConfig));
  pipeline.sadd(getUsersSetKey(), userId);
  await pipeline.exec();
}

export async function getUserIdsWithWorkspaces(): Promise<string[]> {
  const redis = getRedisClient();
  const users = await redis.smembers(getUsersSetKey());
  if (!users || users.length === 0) {
    return [config.defaultUserId];
  }
  return users;
}

export async function pingRedis(): Promise<boolean> {
  try {
    const redis = getRedisClient();
    const result = await redis.ping();
    return result === 'PONG';
  } catch {
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  if (client) {
    await client.quit();
    client = null;
  }
}

