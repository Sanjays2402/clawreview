import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { verifyWebhookSignature } from '@clawreview/github';
import { audit } from '@clawreview/db';
import { InstallationPayloadSchema, PullRequestPayloadSchema } from '@clawreview/types';

import { env } from '../env.js';
import { REVIEW_JOB, getQueue } from '../queue.js';
import { getDeliveryCache } from '../services/delivery-cache.js';
import { getReviewStore } from '../services/review-store.js';
import { getRepoHealth } from '../services/repo-health.js';
import { getWebhookStore } from '../services/webhook-store.js';
import { getMetrics, observeWebhookDelivery } from '@clawreview/telemetry';

const SUPPORTED_PR_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

function parseLoginList(raw: string): Set<string> {
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function shouldSkipAuthor(
  login: string | undefined,
  opts: { allowBots: boolean; skipAuthors: Set<string> },
): { skip: true; reason: 'bot' | 'author' } | { skip: false } {
  if (!login) return { skip: false };
  const lower = login.toLowerCase();
  if (opts.skipAuthors.has(lower)) return { skip: true, reason: 'author' };
  if (!opts.allowBots && lower.endsWith('[bot]')) return { skip: true, reason: 'bot' };
  return { skip: false };
}

export async function registerWebhookRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      (req as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
      try {
        done(null, body.length === 0 ? {} : JSON.parse((body as Buffer).toString('utf8')));
      } catch (err) {
        done(err as Error);
      }
    },
  );

  app.post('/webhooks/github', async (req, reply) => {
    const headerSchema = z.object({
      'x-github-event': z.string(),
      'x-github-delivery': z.string(),
      'x-hub-signature-256': z.string().optional(),
    });
    const headers = headerSchema.safeParse(req.headers);
    if (!headers.success) {
      reply.code(400);
      return { error: 'BadHeaders' };
    }

    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    if (!rawBody) {
      reply.code(400);
      return { error: 'MissingBody' };
    }

    if (env.GITHUB_WEBHOOK_SECRET) {
      const ok = verifyWebhookSignature(rawBody, headers.data['x-hub-signature-256'], env.GITHUB_WEBHOOK_SECRET);
      if (!ok) {
        req.log.warn({ delivery: headers.data['x-github-delivery'] }, 'webhook signature failed');
        reply.code(401);
        return { error: 'BadSignature' };
      }
    } else if (env.NODE_ENV === 'production') {
      reply.code(503);
      return { error: 'WebhookSecretNotConfigured' };
    }

    const event = headers.data['x-github-event'];
    const delivery = headers.data['x-github-delivery'];

    // Idempotency: GitHub will redeliver the exact same payload on retry,
    // and operators sometimes manually replay from the dashboard. Accept
    // the first delivery; ack later ones without enqueueing again.
    const deliveryCache = getDeliveryCache();
    const fresh = deliveryCache.reserve(delivery);
    if (!fresh) {
      req.log.info({ event, delivery }, 'duplicate webhook delivery ignored');
      return { ok: true, duplicate: true, delivery };
    }

    try {
      // Store the raw delivery for operator-driven replay. Capture happens
      // BEFORE handling so we still have the payload if dispatch throws.
      const repoFullName = extractRepoFullName(req.body);
      const webhookStore = getWebhookStore();
      const alreadyStored = webhookStore.get(delivery) !== undefined;
      webhookStore.put({
        deliveryId: delivery,
        event,
        action: extractAction(req.body),
        payload: req.body,
        receivedAt: new Date().toISOString(),
        repoFullName,
        installationId: extractInstallationId(req.body),
      });
      // Bump the ingress-side counter once per accepted delivery so
      // Prometheus and the dashboard's /api/internal/webhook/stats agree
      // on the same numbers from the same source of truth. Distinct from
      // the dispatch-side `webhookEventsTotal{event,action,result}` which
      // only fires once dispatch tags a result -- this one captures every
      // delivery that made it past signature verification.
      if (!alreadyStored) {
        observeWebhookDelivery(
          getMetrics({ service: 'clawreview-server' }),
          event,
          repoFullName,
        );
      }

      const result = await dispatchWebhook(event, delivery, req.body, req.log);
      if (result.statusCode !== undefined) {
        if (result.statusCode >= 400) deliveryCache.release(delivery);
        reply.code(result.statusCode);
      }
      return result.body;
    } catch (err) {
      deliveryCache.release(delivery);
      req.log.error({ err, event, delivery }, 'webhook handling failed');
      if (err instanceof z.ZodError) {
        reply.code(400);
        return { error: 'BadPayload', message: err.message };
      }
      reply.code(500);
      return { error: 'WebhookHandlingFailed' };
    }
  });
}

/**
 * Dispatch logic for a single webhook delivery. Extracted from the route
 * handler so both the live POST endpoint and the operator-facing replay
 * endpoint share one code path. Returns either `{ body }` (200) or
 * `{ statusCode, body }` for explicit non-200 responses.
 */
export async function dispatchWebhook(
  event: string,
  delivery: string,
  body: unknown,
  log: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void; error: (...a: unknown[]) => void },
): Promise<{ statusCode?: number; body: Record<string, unknown> }> {
      if (event === 'pull_request') {
        const payload = PullRequestPayloadSchema.parse(body);
        if (!SUPPORTED_PR_ACTIONS.has(payload.action)) {
          return { body: { ok: true, ignored: true } };
        }
        if (!payload.installation) {
          return { statusCode: 400, body: { error: 'MissingInstallation' } };
        }
        if (payload.pull_request.draft && payload.action !== 'ready_for_review') {
          return { body: { ok: true, ignored: true, reason: 'draft' } };
        }
        const authorSkip = shouldSkipAuthor(payload.pull_request.user?.login, {
          allowBots: env.REVIEW_BOT_PRS,
          skipAuthors: parseLoginList(env.REVIEW_SKIP_AUTHORS),
        });
        if (authorSkip.skip) {
          log.info(
            { author: payload.pull_request.user?.login, reason: authorSkip.reason },
            'webhook ignored: author filter',
          );
          return { body: { ok: true, ignored: true, reason: authorSkip.reason } };
        }
        const health = getRepoHealth();
        if (health.isPaused(payload.repository.owner.login, payload.repository.name)) {
          const state = health.get(payload.repository.owner.login, payload.repository.name);
          log.warn(
            { repo: payload.repository.full_name, reason: state?.pausedReason },
            'webhook ignored: repo paused',
          );
          return {
            body: {
              ok: true,
              ignored: true,
              reason: 'repo_paused',
              pausedUntil: state?.pausedUntil,
            },
          };
        }
        const queue = getQueue();
        const store = getReviewStore();
        const started = await store.start({
          installationId: payload.installation.id,
          owner: payload.repository.owner.login,
          repo: payload.repository.name,
          prNumber: payload.number,
          headSha: payload.pull_request.head.sha,
          baseSha: payload.pull_request.base.sha,
        });
        const jobId = `pr-${payload.repository.full_name}-${payload.number}-${payload.pull_request.head.sha}`;
        try {
          await queue.enqueue(REVIEW_JOB, {
            reviewId: started.id,
            installationId: payload.installation.id,
            owner: payload.repository.owner.login,
            repo: payload.repository.name,
            prNumber: payload.number,
            headSha: payload.pull_request.head.sha,
            baseSha: payload.pull_request.base.sha,
            reason: payload.action,
          }, { jobId });
        } catch (err) {
          // Do not leave this attempt queued if enqueue rejects.
          try {
            await store.fail(started.id, new Error('Review enqueue failed'));
          } catch (markError) {
            log.error({ err: markError, reviewId: started.id }, 'failed to mark unqueued review');
          }
          throw err;
        }
        const metrics = getMetrics({ service: 'clawreview-server' });
        metrics.reviewsStartedTotal.inc({ source: 'webhook' });
        metrics.webhookEventsTotal.inc({ event, action: payload.action, result: 'queued' });
        await audit(
          {
            installationId: String(payload.installation.id),
            actorLogin: payload.pull_request.user?.login ?? 'unknown',
            action: 'review.enqueued',
            subject: `${payload.repository.full_name}#${payload.number}`,
            meta: {
              reviewId: started.id,
              jobId,
              headSha: payload.pull_request.head.sha,
              reason: payload.action,
              source: 'webhook',
              delivery,
            },
          },
          { logger: log as never },
        );
        return { body: { ok: true, queued: jobId, reviewId: started.id } };
      }

      if (event === 'installation' || event === 'installation_repositories') {
        const payload = InstallationPayloadSchema.safeParse(body);
        if (!payload.success) return { body: { ok: true } };
        log.info({ event, action: payload.data.action, installation: payload.data.installation.id }, 'installation event');
        getMetrics({ service: 'clawreview-server' }).webhookEventsTotal.inc({
          event,
          action: payload.data.action,
          result: 'accepted',
        });
        return { body: { ok: true } };
      }

      if (event === 'ping') {
        getMetrics({ service: 'clawreview-server' }).webhookEventsTotal.inc({
          event: 'ping',
          action: 'ping',
          result: 'accepted',
        });
        return { body: { ok: true, pong: true } };
      }
      getMetrics({ service: 'clawreview-server' }).webhookEventsTotal.inc({
        event,
        action: 'unknown',
        result: 'ignored',
      });
      return { body: { ok: true, ignored: true, event } };
}

function extractAction(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'action' in body) {
    const a = (body as { action?: unknown }).action;
    if (typeof a === 'string') return a;
  }
  return undefined;
}

function extractRepoFullName(body: unknown): string | undefined {
  const repo = (body as { repository?: { full_name?: unknown } } | null)?.repository;
  if (repo && typeof repo === 'object' && typeof repo.full_name === 'string') {
    return repo.full_name;
  }
  return undefined;
}

function extractInstallationId(body: unknown): number | undefined {
  const inst = (body as { installation?: { id?: unknown } } | null)?.installation;
  if (inst && typeof inst === 'object' && typeof inst.id === 'number') {
    return inst.id;
  }
  return undefined;
}
