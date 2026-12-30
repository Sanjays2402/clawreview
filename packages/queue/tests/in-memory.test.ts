import { describe, expect, it, vi } from 'vitest';

import { InMemoryQueue } from '../src/in-memory.js';

describe('InMemoryQueue', () => {
  it('delivers an enqueued job to its handler', async () => {
    const q = new InMemoryQueue();
    const seen: unknown[] = [];
    await q.process('review', async (data) => {
      seen.push(data);
    });
    await q.enqueue('review', { pr: 1 });
    await q.enqueue('review', { pr: 2 });
    await q.drain();
    expect(seen).toEqual([{ pr: 1 }, { pr: 2 }]);
    await q.close();
  });

  it('respects delay', async () => {
    const q = new InMemoryQueue();
    const seen: number[] = [];
    await q.process('x', async (data) => {
      seen.push((data as { n: number }).n);
    });
    await q.enqueue('x', { n: 1 }, { delayMs: 30 });
    await new Promise((r) => setTimeout(r, 5));
    expect(seen).toEqual([]);
    await q.drain();
    expect(seen).toEqual([1]);
    await q.close();
  });

  it('reports health and goes not-ok after close', async () => {
    const q = new InMemoryQueue();
    await q.process('x', async () => {});
    await q.enqueue('x', { n: 1 }, { delayMs: 500 });
    const open = await q.health();
    expect(open.ok).toBe(true);
    expect(open.backend).toBe('memory');
    expect(open.pending).toBe(1);
    await q.close();
    const closed = await q.health();
    expect(closed.ok).toBe(false);
    expect(closed.error).toBe('queue_closed');
  });
});

it('runs a new urgent job before a scheduled one', async () => {
  vi.useFakeTimers();
  const q = new InMemoryQueue();
  try {
    const seen: unknown[] = [];
    await q.process('review', async data => { seen.push(data); });
    await q.enqueue('review', 'later', { delayMs: 10000 });
    await vi.advanceTimersByTimeAsync(1);
    await q.enqueue('review', 'now');
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['now']);
    await vi.advanceTimersByTimeAsync(10000);
    expect(seen).toEqual(['now', 'later']);
  } finally {
    await q.close();
    vi.useRealTimers();
  }
});

it('deduplicates explicit ids while pending, running and completed', async () => {
  const q = new InMemoryQueue();
  const seen: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await q.process('review', async data => { seen.push(data); await gate; });
  const submit = () => q.enqueue('review', 1, { jobId: 'same' });
  try {
    await submit();
    await submit();
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    await submit();
    release();
    await q.drain();
    await submit();
    await q.enqueue('review', 2);
    await q.enqueue('review', 2);
    await q.drain();
    expect(seen).toEqual([1, 2, 2]);
  } finally {
    release();
    await q.close();
  }
});
