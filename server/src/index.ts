import Fastify, { FastifyError, FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { config } from './config.js';
import { createRedisClient, closeRedis } from './redis.js';
import { registerRoutes } from './routes.js';
import { BackupScheduler } from './backup-scheduler.js';
import { Redis as RedisClient } from 'ioredis';

const DEFAULT_DEV_SYNC_SECRET = 'synapse_dev_secret_123';

export interface BuildServerOptions {
  customRedis?: RedisClient;
  enableScheduler?: boolean;
  schedulerIntervalMs?: number;
}

export async function buildServer(options: BuildServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: true,
    bodyLimit: 25 * 1024 * 1024,
    routerOptions: {
      maxParamLength: 256,
    },
    logger: process.env.NODE_ENV === 'test' ? false : {
      level: 'info',
    },
    ajv: {
      customOptions: {
        coerceTypes: false,
        allErrors: false,
      },
    },
  });

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      if (config.corsOrigins && config.corsOrigins.length > 0) {
        cb(null, config.corsOrigins.includes(origin));
        return;
      }
      cb(null, origin.startsWith('moz-extension://'));
    },
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  });

  app.setErrorHandler((error, _request, reply) => {
    const err = error as FastifyError;
    if (err.validation || (err.statusCode && err.statusCode >= 400 && err.statusCode < 500)) {
      const statusCode = err.statusCode || 400;
      return reply.status(statusCode).send({
        error: statusCode === 400 ? 'Bad Request' : err.name || 'Client Error',
        message: err.message,
      });
    }

    app.log.error(error);
    return reply.status(500).send({
      error: 'Internal Server Error',
      message: 'An unexpected internal error occurred',
    });
  });

  // Initialize Redis
  createRedisClient(config.redisUrl, options.customRedis);

  // Register API endpoints
  await registerRoutes(app);

  // Initialize and start backup scheduler if enabled
  const shouldEnableScheduler = options.enableScheduler ?? (process.env.NODE_ENV !== 'test');
  if (shouldEnableScheduler) {
    const scheduler = new BackupScheduler(options.schedulerIntervalMs);
    scheduler.start();
    app.addHook('onClose', async () => {
      scheduler.stop();
    });
  }

  return app;
}

async function start() {
  try {
    if (process.env.NODE_ENV === 'production' && config.syncSecret === DEFAULT_DEV_SYNC_SECRET) {
      console.warn(
        '[SECURITY WARNING] Default development SYNC_SECRET is active in production mode. Configure a strong SYNC_SECRET immediately.'
      );
    }

    const server = await buildServer();

    let isShuttingDown = false;
    const shutdown = async (signal: string) => {
      if (isShuttingDown) return;
      isShuttingDown = true;
      console.log(`[SynapseTab Server] Received ${signal}, shutting down gracefully...`);
      try {
        await server.close();
        await closeRedis();
        process.exit(0);
      } catch (shutdownErr) {
        console.error('[SynapseTab Server Shutdown Error]', shutdownErr);
        process.exit(1);
      }
    };

    process.on('SIGINT', () => {
      void shutdown('SIGINT');
    });
    process.on('SIGTERM', () => {
      void shutdown('SIGTERM');
    });

    await server.listen({
      port: config.port,
      host: config.host,
    });

    console.log(`[SynapseTab Server] Listening on http://${config.host}:${config.port}`);
  } catch (err) {
    console.error('[SynapseTab Server Error]', err);
    await closeRedis();
    process.exit(1);
  }
}

// Start server if this is the main entry point
if (process.env.NODE_ENV !== 'test') {
  start();
}
