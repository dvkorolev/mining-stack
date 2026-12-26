import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import miningRoutes from './routes/mining.routes';
import poolApiRoutes from './routes/pool.routes';
import logsRoutes from './routes/logs.routes';
import telegramRoutes from './routes/telegram.routes';
import authRoutes from './routes/auth.routes';
import { setupWebSocket } from './services/websocket.service';
import { startMining } from './services/mining.service';
import { errorHandler } from './middleware/error.middleware';
import { authenticate, optionalAuth } from './middleware/auth.middleware';
import { config, DEV_ACCESS_SECRET, DEV_REFRESH_SECRET } from './config/config';
import { logger } from './utils/logger';
import { initAlertDatabase } from './services/alert.service';
import {
  startAlertDigestScheduler,
  stopAlertDigestScheduler,
  getDigestMetrics,
} from './services/alert-digest.service';

// Initialize express app
const app = express();
const server = http.createServer(app);

// Setup WebSocket Server
setupWebSocket(server);

// Rate limiting
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 100, // Limit each IP to 100 requests per windowMs
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

const strictLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 10, // Limit each IP to 10 requests per windowMs for sensitive endpoints
  message: 'Too many requests, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});

// Middleware
app.use(helmet());

// CORS: explicit comma-separated allowlist required for credentialed cross-origin requests
const allowlist = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const hasExplicitAllowlist = allowlist.length > 0 && !allowlist.includes('*');

let corsOptions: cors.CorsOptions;
if (hasExplicitAllowlist) {
  corsOptions = { origin: allowlist, credentials: true };
} else if (config.env === 'production') {
  logger.warn(
    'CORS_ORIGIN is unset or "*": credentialed CORS disabled in production. ' +
      'Set CORS_ORIGIN to an explicit comma-separated allowlist to enable cookie auth cross-origin.'
  );
  corsOptions = { origin: '*', credentials: false };
} else {
  logger.warn(
    'CORS_ORIGIN is unset or "*": reflecting request origin with credentials (development only).'
  );
  corsOptions = { origin: true, credentials: true };
}
app.use(cors(corsOptions));

app.use(compression()); // Compress responses
app.use(cookieParser());
app.use(express.json());
app.use(morgan('dev'));

// Apply rate limiting to API routes
app.use('/api', apiLimiter);

// Apply optional authentication to all API routes
// This allows both authenticated and unauthenticated access
// Individual routes can require authentication using requireAdmin middleware
app.use('/api', optionalAuth);

// API Routes
app.use('/api', authRoutes); // Auth routes (no authentication required)
app.use('/api', miningRoutes);
app.use('/api', poolApiRoutes); // Pool API monitoring (EMCD, etc.)
app.use('/api/logs', logsRoutes);
app.use('/api/telegram', telegramRoutes);

// Smart health check endpoint
app.get('/health', (req, res) => {
  const checks: any = {
    server: {
      status: 'healthy',
      message: 'Server is running',
      details: { uptime: process.uptime() }
    },
    memory: {
      status: 'healthy',
      message: 'Memory usage normal',
      details: process.memoryUsage()
    }
  };
  
  // Check if mining service is responsive
  try {
    const { getMiningStats } = require('./services/mining.service');
    const stats = getMiningStats();
    checks.mining_service = {
      status: 'healthy',
      message: 'Mining service operational',
      details: {
        active_miners: stats.activeMiners || 0,
        total_hashrate: stats.totalHashrate || 0
      }
    };
  } catch (error) {
    checks.mining_service = {
      status: 'degraded',
      message: 'Mining service unavailable',
      details: { error: String(error) }
    };
  }
  
  // Determine overall status
  const statuses = Object.values(checks).map((c: any) => c.status);
  const overallStatus = statuses.includes('unhealthy') ? 'unhealthy' 
    : statuses.includes('degraded') ? 'degraded' 
    : 'healthy';
  
  const statusCode = overallStatus === 'unhealthy' ? 503 : 200;
  
  res.status(statusCode).json({
    status: overallStatus,
    timestamp: new Date().toISOString(),
    checks
  });
});

// Basic Prometheus metrics endpoint
app.get('/metrics', (req, res) => {
  const { getMiningStats } = require('./services/mining.service');
  const { getAlertPersistenceMetrics } = require('./services/alert.service');
  const { getNotificationMetrics, getNotifyChannel } = require('./services/notifier.service');

  const stats = getMiningStats();
  const alertMetrics = getAlertPersistenceMetrics();
  const notifyMetrics = getNotificationMetrics();

  // Simple Prometheus text format
  const metrics = [
    `# HELP mining_hashrate_total Total hashrate in TH/s`,
    `# TYPE mining_hashrate_total gauge`,
    `mining_hashrate_total ${stats.totalHashrate || 0}`,
    ``,
    `# HELP mining_active_miners Number of active miners`,
    `# TYPE mining_active_miners gauge`,
    `mining_active_miners ${stats.activeMiners || 0}`,
    ``,
    `# HELP mining_total_mined Total amount mined`,
    `# TYPE mining_total_mined counter`,
    `mining_total_mined ${stats.totalMined || 0}`,
    ``,
    `# HELP alert_queue_pending Number of alert writes currently pending in the queue`,
    `# TYPE alert_queue_pending gauge`,
    `alert_queue_pending ${alertMetrics.pendingWrites}`,
    ``,
    `# HELP alert_queue_max_pending Maximum observed pending alert writes`,
    `# TYPE alert_queue_max_pending gauge`,
    `alert_queue_max_pending ${alertMetrics.maxPendingWrites}`,
    ``,
    `# HELP alert_queue_enqueued_total Total alert writes enqueued`,
    `# TYPE alert_queue_enqueued_total counter`,
    `alert_queue_enqueued_total ${alertMetrics.enqueuedWrites}`,
    ``,
    `# HELP alert_queue_completed_total Total alert writes completed`,
    `# TYPE alert_queue_completed_total counter`,
    `alert_queue_completed_total ${alertMetrics.completedWrites}`,
    ``,
    `# HELP alert_queue_failed_total Total alert writes that failed`,
    `# TYPE alert_queue_failed_total counter`,
    `alert_queue_failed_total ${alertMetrics.failedWrites}`,
    ``,
    `# HELP alert_queue_last_latency_ms Most recent queue wait time in milliseconds`,
    `# TYPE alert_queue_last_latency_ms gauge`,
    `alert_queue_last_latency_ms ${alertMetrics.lastQueueLatencyMs}`,
    ``,
    `# HELP alert_queue_average_latency_ms Average queue wait time in milliseconds`,
    `# TYPE alert_queue_average_latency_ms gauge`,
    `alert_queue_average_latency_ms ${alertMetrics.averageQueueLatencyMs}`,
    ``,
    `# HELP alert_queue_last_duration_ms Most recent alert write duration in milliseconds`,
    `# TYPE alert_queue_last_duration_ms gauge`,
    `alert_queue_last_duration_ms ${alertMetrics.lastWriteDurationMs}`,
    ``,
    `# HELP alert_queue_average_duration_ms Average alert write duration in milliseconds`,
    `# TYPE alert_queue_average_duration_ms gauge`,
    `alert_queue_average_duration_ms ${alertMetrics.averageWriteDurationMs}`,
    ``,
    // Delivery is reported, never assumed: `not_delivered` is a stub channel doing
    // its job, `unverified` is a channel that returned without confirming anything.
    // A rise in either while alerts fire means nobody is being told.
    `# HELP alert_notifications_total Alert notification attempts by channel and outcome`,
    `# TYPE alert_notifications_total counter`,
    ...(notifyMetrics.length
      ? notifyMetrics.map(
          (m: { channel: string; outcome: string; count: number }) =>
            `alert_notifications_total{channel="${m.channel}",outcome="${m.outcome}"} ${m.count}`
        )
      : [`# (no notification attempted yet)`]),
    ``,
    `# HELP alert_notify_channel_info The configured notification channel`,
    `# TYPE alert_notify_channel_info gauge`,
    `alert_notify_channel_info{channel="${getNotifyChannel()}"} 1`,
    ``,
    ...(() => {
      const digest = getDigestMetrics();
      return [
        `# HELP alert_digest_enabled Whether the periodic alert digest scheduler is enabled`,
        `# TYPE alert_digest_enabled gauge`,
        `alert_digest_enabled ${digest.enabled ? 1 : 0}`,
        ``,
        `# HELP alert_digest_runs_total Alert digest runs by outcome`,
        `# TYPE alert_digest_runs_total counter`,
        `alert_digest_runs_total{outcome="sent"} ${digest.runs.sent}`,
        `alert_digest_runs_total{outcome="empty"} ${digest.runs.empty}`,
        `alert_digest_runs_total{outcome="not_delivered"} ${digest.runs.not_delivered}`,
      ];
    })(),
  ].join('\n');

  res.set('Content-Type', 'text/plain');
  res.send(metrics);
});

// Error handling middleware
app.use(errorHandler);

// Validate JWT secrets before accepting traffic
const validateJwtSecrets = (): void => {
  const accessSecret = process.env.JWT_ACCESS_SECRET;
  const refreshSecret = process.env.JWT_REFRESH_SECRET;

  const accessInvalid = !accessSecret || accessSecret === DEV_ACCESS_SECRET;
  const refreshInvalid = !refreshSecret || refreshSecret === DEV_REFRESH_SECRET;

  if (accessInvalid || refreshInvalid) {
    const invalidVars: string[] = [];
    if (accessInvalid) invalidVars.push('JWT_ACCESS_SECRET');
    if (refreshInvalid) invalidVars.push('JWT_REFRESH_SECRET');

    if (config.env === 'production') {
      logger.error(`JWT secrets are required in production and must not use the dev defaults. Set ${invalidVars.join(' and ')}.`);
      process.exit(1);
    }

    logger.warn(`JWT secrets are unset or using dev defaults (${invalidVars.join(' and ')}). JWT tokens are forgeable in this environment.`);
  }
};

// Start server
const PORT = config.port || 5000;
server.listen(PORT, async () => {
  validateJwtSecrets();

  logger.info(`Server is running on port ${PORT}`);
  console.log(`Server is running on http://localhost:${PORT}`);

  // Pool configuration removed - miners store their own pool settings

  // Initialize miners from YAML if database is empty
  try {
    const { initializeMinersFromYAML } = require('./config/miners.config');
    initializeMinersFromYAML();
  } catch (error) {
    logger.error('Failed to initialize miners from YAML:', error);
  }


  // Initialize alert database (must run after data volume is mounted)
  try {
    initAlertDatabase();
    logger.info('Alert database initialized');
    startAlertDigestScheduler();
  } catch (error) {
    logger.error('Failed to initialize alert database:', error);
  }

  // Auto-start mining simulation
  try {
    await startMining();
    logger.info('Mining simulation started automatically');
  } catch (error) {
    logger.error('Failed to start mining simulation:', error);
  }

  // Auto-initialize Telegram bot if credentials are available in database
  try {
    const { getDatabase } = require('./services/database.service');
    const { initTelegramBot } = require('./services/telegram.service');
    const db = getDatabase();
    
    // Load credentials from database only
    const token = db.getSetting('telegram_bot_token');
    const chatId = db.getSetting('telegram_chat_id');
    
    if (token && chatId) {
      initTelegramBot(token, chatId);
      logger.info('Telegram bot initialized from database');
    } else {
      logger.info('Telegram bot not configured. Use Settings page to configure.');
    }
  } catch (error) {
    logger.warn('Failed to auto-initialize Telegram bot:', error);
  }
});

// Graceful shutdown handler
const gracefulShutdown = async (signal: string) => {
  logger.info(`${signal} received. Starting graceful shutdown...`);
  
  // Stop accepting new connections
  server.close(async () => {
    logger.info('HTTP server closed');
    
    try {
      // Stop alert digest scheduler
      stopAlertDigestScheduler();

      // Stop mining service
      const { stopMining } = require('./services/mining.service');
      await stopMining();
      logger.info('Mining service stopped');
      
      // Close database connections
      const { getDatabase } = require('./services/database.service');
      const db = getDatabase();
      db.close();
      logger.info('Database connections closed');
      
      // Close WebSocket connections
      const { closeWebSocket } = require('./services/websocket.service');
      closeWebSocket();
      logger.info('WebSocket connections closed');
      
      logger.info('Graceful shutdown completed');
      process.exit(0);
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
      process.exit(1);
    }
  });
  
  // Force shutdown after 30 seconds
  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 30000);
};

// Register shutdown handlers
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception:', error);
  gracefulShutdown('uncaughtException');
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled rejection at:', promise, 'reason:', reason);
  gracefulShutdown('unhandledRejection');
});

export { app, server };
