import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { createLogger, newRequestId, captureException } from '@clawreview/telemetry';

import { env } from './env.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerMetrics } from './plugins/metrics.js';
import { registerApiAuth } from './plugins/api-auth.js';
import { registerRateLimit, registerOperatorPollRateLimitWithEnv } from './plugins/rate-limit.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { registerReviewsRoutes } from './routes/reviews.js';
import { registerInstallationsRoutes } from './routes/installations.js';
import { registerAuditRoutes } from './routes/audit.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerStatsRoutes } from './routes/stats.js';
import { registerBudgetRoutes } from './routes/budget.js';
import { registerRerunRoutes } from './routes/rerun.js';
import { registerRepoHealthRoutes } from './routes/repo-health.js';
import { registerSlaRoutes } from './routes/sla.js';
import { registerGdprRoutes } from './routes/gdpr.js';
import { registerInternalQueueRoutes } from './routes/internal-queue.js';
import { registerWebhookReplayRoutes } from './routes/webhook-replay.js';

export async function buildServer(): Promise<FastifyInstance> {
  // Fastify builds its instance types around FastifyBaseLogger, so keep
  // that type here: every route/plugin helper takes a plain FastifyInstance.
  const logger: FastifyBaseLogger = createLogger({
    service: 'clawreview-server',
    level: env.LOG_LEVEL,
    pretty: env.NODE_ENV === 'development',
  });

  const app = Fastify({
    loggerInstance: logger,
    genReqId: () => newRequestId(),
    disableRequestLogging: false,
    trustProxy: true,
    bodyLimit: 5 * 1024 * 1024,
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: [env.DASHBOARD_URL], credentials: true });
  await app.register(rateLimit, {
    max: 240,
    timeWindow: '1 minute',
    allowList: (req) => req.url.startsWith('/healthz') || req.url.startsWith('/metrics'),
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  await registerMetrics(app);
  await registerApiAuth(app);
  // Operator-poll class is registered BEFORE the default per-token
  // limiter so a dashboard hammering /api/internal/webhook/{recent,stats}
  // consumes its dedicated bucket first. The default limiter still
  // observes the same request afterwards (so a wildly misbehaving
  // dashboard still trips the global ceiling), but normal polling
  // traffic stays out of the operator's budget for rerun / replay work.
  await registerOperatorPollRateLimitWithEnv(app);
  await registerRateLimit(app);
  await registerHealthRoutes(app);
  await registerWebhookRoutes(app);
  await registerReviewsRoutes(app);
  await registerInstallationsRoutes(app);
  await registerAuditRoutes(app);
  await registerConfigRoutes(app);
  await registerStatsRoutes(app);
  await registerBudgetRoutes(app);
  await registerRerunRoutes(app);
  await registerRepoHealthRoutes(app);
  await registerSlaRoutes(app);
  await registerGdprRoutes(app);
  await registerInternalQueueRoutes(app);
  await registerWebhookReplayRoutes(app);

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    req.log.error({ err }, 'unhandled error');
    const status = err.statusCode ?? 500;
    // Only forward genuine server-side faults to Sentry. 4xx errors
    // (validation, auth, rate-limit) are caller mistakes and would just
    // create noise. Captures are no-ops when SENTRY_DSN is unset.
    if (status >= 500) {
      captureException(err, {
        requestId: req.id,
        method: req.method,
        url: req.url,
        route:
          (req as { routeOptions?: { url?: string } }).routeOptions?.url ??
          (req as { routerPath?: string }).routerPath ??
          'unmatched',
      });
    }
    reply.code(status).send({
      error: err.name || 'InternalServerError',
      message: status >= 500 ? 'Internal Server Error' : err.message,
      requestId: req.id,
    });
  });

  return app;
}
