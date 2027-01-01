import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

process.env.GITHUB_WEBHOOK_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

const { computeSignature } = await import('@clawreview/github');
const { buildServer } = await import('../src/server.js');
const { getQueue } = await import('../src/queue.js');
const { getReviewStore } = await import('../src/services/review-store.js');
const { getMetrics, resetMetricsForTests } = await import('@clawreview/telemetry');

const PR_PAYLOAD = JSON.stringify({
  action: 'opened',
  number: 7,
  pull_request: {
    id: 1,
    number: 7,
    title: 'Test PR',
    state: 'open',
    draft: false,
    head: { sha: 'abc123', ref: 'feat/x' },
    base: { sha: 'def456', ref: 'main' },
    user: { login: 'sanjay' },
  },
  repository: {
    id: 42,
    name: 'demo',
    full_name: 'sanjay/demo',
    owner: { login: 'sanjay', id: 1 },
  },
  installation: { id: 99 },
});

describe('POST /webhooks/github', () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();
  });
  afterAll(async () => app.close());
  afterEach(() => vi.restoreAllMocks());

  it('rejects when signature is missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'd1',
        'content-type': 'application/json',
      },
      payload: PR_PAYLOAD,
    });
    expect(res.statusCode).toBe(401);
  });

  it('accepts when signature is correct', async () => {
    const sig = computeSignature(PR_PAYLOAD, 'test-secret');
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'd2',
        'x-hub-signature-256': sig,
        'content-type': 'application/json',
      },
      payload: PR_PAYLOAD,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.ok).toBe(true);
    expect(json.queued).toMatch(/pr-sanjay\/demo-7-abc123/);
    expect(json.reviewId).toMatch(/^rv_/);
  });

  it('responds to ping', async () => {
    const body = JSON.stringify({ zen: 'hello' });
    const sig = computeSignature(body, 'test-secret');
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'x-github-event': 'ping',
        'x-github-delivery': 'd3',
        'x-hub-signature-256': sig,
        'content-type': 'application/json',
      },
      payload: body,
    });
    expect(res.json()).toEqual({ ok: true, pong: true });
  });

  it('treats a redelivered webhook as a duplicate', async () => {
    const sig = computeSignature(PR_PAYLOAD, 'test-secret');
    const headers = {
      'x-github-event': 'pull_request',
      'x-github-delivery': 'dup-1',
      'x-hub-signature-256': sig,
      'content-type': 'application/json',
    };
    const first = await app.inject({ method: 'POST', url: '/webhooks/github', headers, payload: PR_PAYLOAD });
    expect(first.statusCode).toBe(200);
    expect(first.json().duplicate).toBeUndefined();
    const firstReviewId = first.json().reviewId;

    const second = await app.inject({ method: 'POST', url: '/webhooks/github', headers, payload: PR_PAYLOAD });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ ok: true, duplicate: true, delivery: 'dup-1' });

    // sanity: third delivery with a NEW id is processed again
    const third = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: { ...headers, 'x-github-delivery': 'dup-2' },
      payload: PR_PAYLOAD,
    });
    expect(third.statusCode).toBe(200);
    expect(third.json().reviewId).not.toBe(firstReviewId);
  });

  function deliver(delivery: string, body: string) {
    return app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': delivery,
        'x-hub-signature-256': computeSignature(body, 'test-secret'),
        'content-type': 'application/json',
      },
      payload: body,
    });
  }

  function payloadFor(headSha: string) {
    const payload = JSON.parse(PR_PAYLOAD);
    payload.pull_request.head.sha = headSha;
    return JSON.stringify(payload);
  }

  it('retries a delivery after enqueue fails, then deduplicates it', async () => {
    resetMetricsForTests();
    const store = getReviewStore();
    const start = vi.spyOn(store, 'start');
    const enqueue = vi.spyOn(getQueue(), 'enqueue').mockRejectedValueOnce(new Error('Redis is down'));
    const body = payloadFor('retry-head');

    const failed = await deliver('retry-1', body);
    const retry = await deliver('retry-1', body);
    const duplicate = await deliver('retry-1', body);

    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toHaveProperty('queued');
    expect(failed.statusCode).toBe(500);
    expect(duplicate.json()).toMatchObject({ duplicate: true, delivery: 'retry-1' });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(2);
    const failedRecord = await start.mock.results[0]!.value;
    expect((await store.get(failedRecord.id))?.status).toBe('failed');
    expect(retry.json().reviewId).not.toBe(failedRecord.id);
    const metrics = await getMetrics({ service: 'clawreview-server' }).registry.metrics();
    expect(metrics).toMatch(/^clawreview_webhook_deliveries_total\{[^}]*event="pull_request"[^}]*repo="sanjay\/demo"[^}]*\} 1$/m);
  });

  it('starts only one review for simultaneous deliveries', async () => {
    const queue = getQueue();
    const original = queue.enqueue.bind(queue);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const enqueue = vi.spyOn(queue, 'enqueue').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return original(...args);
    });
    const start = vi.spyOn(getReviewStore(), 'start');
    const body = payloadFor('concurrent-head');
    const first = deliver('concurrent-1', body);
    await started;
    let duplicate;
    try {
      duplicate = await deliver('concurrent-1', body);
    } finally {
      resume();
    }
    const accepted = await first;
    expect(accepted.json()).toHaveProperty('queued');
    expect(duplicate.json()).toMatchObject({ duplicate: true });
    expect(start).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('keeps malformed pull request payloads at 400', async () => {
    const body = JSON.stringify({ action: 'opened' });
    expect((await deliver('bad-1', body)).statusCode).toBe(400);
  });

  it('ignores a PR opened by a bot account by default', async () => {
    const botPayload = JSON.stringify({
      ...JSON.parse(PR_PAYLOAD),
      pull_request: {
        ...JSON.parse(PR_PAYLOAD).pull_request,
        user: { login: 'dependabot[bot]' },
      },
    });
    const sig = computeSignature(botPayload, 'test-secret');
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'bot-1',
        'x-hub-signature-256': sig,
        'content-type': 'application/json',
      },
      payload: botPayload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, ignored: true, reason: 'bot' });
  });
});
