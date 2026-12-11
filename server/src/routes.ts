import { createHash, timingSafeEqual } from 'node:crypto';
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  SyncPayloadSchema,
  BackupConfigSchema,
  isValidUserId,
  isValidBackupId,
} from './schema.js';
import {
  SyncPayload,
  HealthResponse,
  SyncResponse,
  BackupRecord,
  BackupConfig,
  BackupListResponse,
  TabItem,
} from './types.js';
import {
  saveWorkspaceSnapshot,
  getWorkspaceSnapshot,
  deleteWorkspaceSnapshot,
  pingRedis,
  saveBackup,
  listBackups,
  getBackup,
  deleteBackup,
  getBackupConfig,
  setBackupConfig,
} from './redis.js';
import { config } from './config.js';
import { exportToSynapseFormat, importFromSynapseFormat } from './backup-format.js';

const APP_VERSION = '1.7.0';

function safeCompareSecret(provided: string, expected: string): boolean {
  const providedHash = createHash('sha256').update(provided).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedHash, expectedHash);
}

function resolveUserId(request: FastifyRequest, reply: FastifyReply): string | null {
  const rawUserId = request.headers['x-user-id'];
  if (rawUserId === undefined) {
    return config.defaultUserId;
  }
  if (!isValidUserId(rawUserId)) {
    reply.status(400).send({
      error: 'Bad Request',
      message: 'Invalid x-user-id header',
    });
    return null;
  }
  return rawUserId;
}

function validateBackupId(id: string, reply: FastifyReply): boolean {
  if (!isValidBackupId(id)) {
    reply.status(400).send({
      error: 'Bad Request',
      message: 'Invalid backup id parameter',
    });
    return false;
  }
  return true;
}

function synthesizeBackupExport(record: BackupRecord) {
  if (record.backup) {
    return record.backup;
  }
  const pinnedTabs: TabItem[] = record.snapshot.workspaces.flatMap((w) =>
    (w.tabs || []).filter((t) => t.pinned)
  );
  return exportToSynapseFormat(record.snapshot.workspaces, pinnedTabs, APP_VERSION);
}

export async function registerRoutes(fastify: FastifyInstance): Promise<void> {
  // Authentication preHandler hook for sync and backup routes
  const authenticateBearer = async (request: FastifyRequest, reply: FastifyReply) => {
    const authHeader = request.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string') {
      reply.status(401).send({
        error: 'Unauthorized',
        message: 'Missing Authorization header',
      });
      return;
    }

    const parts = authHeader.trim().split(/\s+/);
    if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
      reply.status(401).send({
        error: 'Unauthorized',
        message: 'Invalid Authorization header format. Expected Bearer <token>',
      });
      return;
    }

    if (!safeCompareSecret(parts[1], config.syncSecret)) {
      reply.status(401).send({
        error: 'Unauthorized',
        message: 'Invalid sync secret',
      });
      return;
    }
  };

  // GET /api/v1/health - Readiness probe returning 200 OK and Redis ping status
  fastify.get('/api/v1/health', async (_request, reply) => {
    const isRedisConnected = await pingRedis();
    const response: HealthResponse = {
      status: isRedisConnected ? 'healthy' : 'degraded',
      redis: isRedisConnected ? 'connected' : 'disconnected',
      uptime: Math.floor(process.uptime()),
      timestamp: Math.floor(Date.now() / 1000),
      version: APP_VERSION,
    };

    if (!isRedisConnected) {
      return reply.status(503).send(response);
    }

    return reply.status(200).send(response);
  });

  // POST /api/v1/sync - Validates payload schema and persists workspace snapshot to Redis
  fastify.post<{ Body: SyncPayload }>(
    '/api/v1/sync',
    {
      preHandler: [authenticateBearer],
      schema: {
        body: SyncPayloadSchema,
      },
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const payload = request.body;
      await saveWorkspaceSnapshot(userId, payload);

      const response: SyncResponse = {
        status: 'ok',
        updated_at: payload.updated_at,
        ...(payload.version !== undefined ? { version: payload.version } : {}),
      };

      return reply.status(200).send(response);
    }
  );

  // GET /api/v1/sync - Returns the latest workspace snapshot
  fastify.get(
    '/api/v1/sync',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const snapshot = await getWorkspaceSnapshot(userId);

      if (!snapshot) {
        return reply.status(404).send({
          error: 'Not Found',
          message: `No workspace snapshot found for user: ${userId}`,
        });
      }

      return reply.status(200).send(snapshot);
    }
  );

  // DELETE /api/v1/sync - Deletes the active workspace snapshot from Redis
  fastify.delete(
    '/api/v1/sync',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const deleted = await deleteWorkspaceSnapshot(userId);

      return reply.status(200).send({
        status: 'ok',
        deleted,
        message: `Workspaces for user ${userId} deleted from remote server`,
      });
    }
  );

  // GET /api/v1/backups - Returns list of user's backups + current backup configuration
  fastify.get(
    '/api/v1/backups',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const [backups, userConfig] = await Promise.all([
        listBackups(userId),
        getBackupConfig(userId),
      ]);

      const response: BackupListResponse = {
        backups,
        config: userConfig,
      };

      return reply.status(200).send(response);
    }
  );

  // POST /api/v1/backups - Triggers an immediate manual backup of the current workspace snapshot
  fastify.post(
    '/api/v1/backups',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const snapshot = await getWorkspaceSnapshot(userId);

      if (!snapshot) {
        return reply.status(400).send({
          error: 'Bad Request',
          message: 'Cannot create backup: no workspace snapshot found yet for user.',
        });
      }

      const userConfig = await getBackupConfig(userId);
      const backupId = `bk_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      const totalTabs = snapshot.workspaces.reduce(
        (acc, ws) => acc + (ws.tabs ? ws.tabs.length : 0),
        0
      );

      // Persist only snapshot in Redis to avoid duplicating workspace data
      const record: BackupRecord = {
        id: backupId,
        timestamp: Date.now(),
        reason: 'manual',
        workspaces_count: snapshot.workspaces.length,
        tabs_count: totalTabs,
        client_id: snapshot.client_id,
        snapshot,
      };

      await saveBackup(userId, record, userConfig.retentionCopies);

      return reply.status(201).send({
        ...record,
        backup: synthesizeBackupExport(record),
      });
    }
  );

  // GET /api/v1/backups/:id - Returns full backup record including snapshot details (for exploration)
  fastify.get<{ Params: { id: string } }>(
    '/api/v1/backups/:id',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const { id } = request.params;
      if (!validateBackupId(id, reply)) return;

      const backup = await getBackup(userId, id);

      if (!backup) {
        return reply.status(404).send({
          error: 'Not Found',
          message: `Backup ${id} not found`,
        });
      }

      return reply.status(200).send({
        ...backup,
        backup: synthesizeBackupExport(backup),
      });
    }
  );

  // GET /api/v1/backups/:id/download - Downloads the backup JSON file in native SynapseTab format
  fastify.get<{ Params: { id: string } }>(
    '/api/v1/backups/:id/download',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const { id } = request.params;
      if (!validateBackupId(id, reply)) return;

      const backup = await getBackup(userId, id);

      if (!backup) {
        return reply.status(404).send({
          error: 'Not Found',
          message: `Backup ${id} not found`,
        });
      }

      const backupData = synthesizeBackupExport(backup);
      const safeFilename = `synapsetab-backup-${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;

      reply.header('Content-Type', 'application/json; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="${safeFilename}"`);
      return reply.status(200).send(backupData);
    }
  );

  // POST /api/v1/backups/:id/restore - Restores backup snapshot to the active workspace state
  fastify.post<{ Params: { id: string } }>(
    '/api/v1/backups/:id/restore',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const { id } = request.params;
      if (!validateBackupId(id, reply)) return;

      const backup = await getBackup(userId, id);

      if (!backup) {
        return reply.status(404).send({
          error: 'Not Found',
          message: `Backup ${id} not found`,
        });
      }

      let restoredWorkspaces = backup.snapshot.workspaces;
      if (backup.backup) {
        try {
          const importResult = importFromSynapseFormat(backup.backup);
          restoredWorkspaces = importResult.workspaces;
        } catch (e) {
          console.warn('[Restore] Failed to parse backup.backup with importFromSynapseFormat, falling back to snapshot:', e);
          restoredWorkspaces = backup.snapshot.workspaces;
        }
      }

      const restoredPayload: SyncPayload = {
        ...backup.snapshot,
        workspaces: restoredWorkspaces,
        updated_at: Math.floor(Date.now() / 1000),
      };

      await saveWorkspaceSnapshot(userId, restoredPayload);

      return reply.status(200).send({
        status: 'ok',
        message: `Backup ${id} restored successfully`,
        restored_snapshot: restoredPayload,
        backup: synthesizeBackupExport(backup),
      });
    }
  );

  // DELETE /api/v1/backups/:id - Deletes a backup from Redis
  fastify.delete<{ Params: { id: string } }>(
    '/api/v1/backups/:id',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const { id } = request.params;
      if (!validateBackupId(id, reply)) return;

      const deleted = await deleteBackup(userId, id);
      if (!deleted) {
        return reply.status(404).send({
          error: 'Not Found',
          message: `Backup ${id} not found`,
        });
      }

      return reply.status(200).send({
        status: 'ok',
        message: `Backup ${id} deleted successfully`,
      });
    }
  );

  // GET /api/v1/backups/config - Returns backup schedule and retention config
  fastify.get(
    '/api/v1/backups/config',
    {
      preHandler: [authenticateBearer],
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const userConfig = await getBackupConfig(userId);
      return reply.status(200).send(userConfig);
    }
  );

  // POST /api/v1/backups/config - Updates backup schedule and retention config
  fastify.post<{ Body: BackupConfig }>(
    '/api/v1/backups/config',
    {
      preHandler: [authenticateBearer],
      schema: {
        body: BackupConfigSchema,
      },
    },
    async (request, reply) => {
      const userId = resolveUserId(request, reply);
      if (!userId) return;

      const newConfig = request.body;
      await setBackupConfig(userId, newConfig);

      return reply.status(200).send({
        status: 'ok',
        config: newConfig,
      });
    }
  );
}

