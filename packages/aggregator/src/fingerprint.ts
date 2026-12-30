import { createHash } from 'node:crypto';

import type { Finding } from '@clawreview/types';

const REGION_SIZE = 10;

/** Persisted report ID. Keep the ten-line buckets for compatibility with existing exports. */
export function fingerprint(f: Finding): string {
  const region = Math.floor(Math.max(1, f.startLine) / REGION_SIZE);
  return fingerprintInRegion(f, region);
}

function fingerprintInRegion(f: Finding, region: number): string {
  const titleNorm = normalize(f.title);
  const rationaleHash = sha1(normalize(f.rationale)).slice(0, 8);
  const parts = [
    f.agent,
    f.category,
    f.severity,
    f.file,
    `r${region}`,
    titleNorm,
    rationaleHash,
  ].join('\u0001');
  return sha1(parts).slice(0, 16);
}

/**
 * Index a set of findings by fingerprint. Later entries overwrite earlier
 * ones, so callers passing both "open" and "dismissed" lists should pass
 * the canonical/winning state last.
 */
export function indexByFingerprint<T extends Finding>(findings: T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const f of findings) {
    map.set(fingerprint(f), f);
  }
  return map;
}

export interface BaselineDelta {
  /** Findings present in current that were not in baseline. */
  added: Finding[];
  /** Findings present in baseline that are no longer in current. */
  removed: Finding[];
  /** Findings matched across both runs, in current report order. */
  unchanged: Finding[];
}

/**
 * Match occurrences one to one, nearest lines first. As before, allow shifts
 * of up to nine lines, but don't make crossing a ten-line boundary special.
 * For equal distances, prefer the earlier baseline line, then input order.
 */
export function matchFindingLocations(current: Finding[], baseline: Finding[]): Map<number, number> {
  const matches = new Map<number, number>();
  if (!baseline.length || !current.length) return matches;
  const byContent = new Map<string, Map<number, number[]>>();
  for (let i = baseline.length - 1; i >= 0; i--) {
    const f = baseline[i]!;
    const key = fingerprintInRegion(f, 0);
    const byLine = byContent.get(key) ?? new Map<number, number[]>();
    const slots = byLine.get(f.startLine) ?? [];
    slots.push(i);
    byLine.set(f.startLine, slots);
    byContent.set(key, byLine);
  }
  const groups = current.map((f) => byContent.get(fingerprintInRegion(f, 0)));
  for (let distance = 0; distance < REGION_SIZE; distance++) {
    current.forEach((f, i) => {
      const group = groups[i];
      if (!group || matches.has(i)) return;
      const previous = group.get(f.startLine - distance)?.pop()
        ?? (distance ? group.get(f.startLine + distance)?.pop() : undefined);
      if (previous !== undefined) matches.set(i, previous);
    });
  }
  return matches;
}

export function diffAgainstBaseline(current: Finding[], baseline: Finding[]): BaselineDelta {
  const matches = matchFindingLocations(current, baseline);
  const used = new Set(matches.values());
  return {
    added: current.filter((_, i) => !matches.has(i)),
    removed: baseline.filter((_, i) => !used.has(i)),
    unchanged: current.filter((_, i) => matches.has(i)),
  };
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}
