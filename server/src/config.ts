import dotenv from 'dotenv';

dotenv.config();

export type BackupFrequency = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'disabled';

export interface ServerConfig {
  port: number;
  host: string;
  redisUrl: string;
  syncSecret: string;
  defaultUserId: string;
  backupInterval: BackupFrequency;
  backupRetentionCopies: number;
  corsOrigins?: string[];
}

function parseRetentionCopies(raw?: string): number {
  const parsed = parseInt(raw || '10', 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return 10;
  }
  return Math.min(100, Math.max(1, parsed));
}

function parseCorsOrigins(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const origins = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return origins.length > 0 ? origins : undefined;
}

export const config: ServerConfig = {
  port: parseInt(process.env.PORT || '8080', 10),
  host: process.env.HOST || '0.0.0.0',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  syncSecret: process.env.SYNC_SECRET || 'synapse_dev_secret_123',
  defaultUserId: process.env.USER_ID || 'default',
  backupInterval: (process.env.BACKUP_INTERVAL as BackupFrequency) || 'daily',
  backupRetentionCopies: parseRetentionCopies(process.env.BACKUP_RETENTION_COPIES),
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
};
