import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  aggregate,
  computeDigestDrift,
  findingDigest,
  findingDigestWithFilterReport,
  normaliseDigestMinConfidence,
  normaliseDigestSeverityThreshold,
  toSarif,
  toJUnitXml,
  toCsv,
  renderReviewReport,
} from '@clawreview/aggregator';
import { getMetrics, observeReviewDigestDrift, observeReviewDigestFilterApplied, observeReviewFilterReportRead, observeReviewFilterReportReadDuration, observeReviewFilterReportReadProjection } from '@clawreview/telemetry';
import type { Severity } from '@clawreview/types';

import { getReviewStore } from '../services/review-store.js';

const ListQuerySchema = z.object({
  installation: z.coerce.number().int().positive().optional(),
  owner: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  status: z.enum(['queued', 'running', 'completed', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().optional(),
});

export async function registerReviewsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/reviews', { preHandler: app.requireRole('readonly') }, async (req, reply) => {
    const store = getReviewStore();
    const parsed = ListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      reply.code(400);
      return { error: 'BadQuery', issues: parsed.error.flatten() };
    }
    const { installation, ...rest } = parsed.data;
    const result = await store.list({ installationId: installation, ...rest });
    return {
      items: result.items.map(toReviewListDto),
      nextCursor: result.nextCursor,
    };
  });

  app.get('/api/reviews/:id', { preHandler: app.requireRole('readonly') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    if (!params.success) {
      reply.code(400);
      return { error: 'BadInput' };
    }
    const rec = await store.get(params.data.id);
    if (!rec) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    return toReviewDetailDto(rec);
  });

  /**
   * GET /api/reviews/:id/digest
   *
   * Lightweight drift DTO returning `{ persisted, fresh, drift }` so the
   * dashboard's "review header counts are stale, refresh comment?"
   * banner can answer the question with a single round-trip instead of
   * pulling every finding through /api/reviews/:id and recomputing in
   * the browser.
   *
   * `persisted` echoes the worker-written digest verbatim (null on a
   * legacy review that pre-dates tick 12). `fresh` is a recompute over
   * the current `findings` array using the same top-N caps the worker
   * used (8/8), so a dashboard that already cached the persisted
   * top-files / top-agents slices can compare identical shapes
   * directly. `drift` is the tick-13 `computeDigestDrift(persisted,
   * fresh)` report; when `persisted` is null we synthesise an empty
   * persisted digest so drift surfaces as "every fresh bucket is a
   * positive delta" (matches the existing empty-persisted contract
   * pinned in packages/aggregator/tests/digest.test.ts).
   *
   * Fires `clawreview_review_digest_drift_total{kind}` once per accepted
   * call so Prom can graph the stale-rate across all reviews. The
   * closed `['fresh', 'stale']` label set guards against typo drift.
   *
   * Auth: readonly (same as /api/reviews/:id; this is a derived view).
   */
  app.get('/api/reviews/:id/digest', { preHandler: app.requireRole('readonly') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    if (!params.success) {
      reply.code(400);
      return { error: 'BadInput' };
    }
    // Tick 15: `?recompute=fresh|cached` toggle. The default behaviour
    // recomputes the digest on every request (matches tick 14's
    // contract). `cached` skips the recompute and returns ONLY the
    // persisted digest -- useful when a dashboard already pulled the
    // full /api/reviews/:id body and just wants the persisted shape
    // without a second tree walk over `findings`.
    //
    // Shape per mode:
    //   - fresh   (default): { persisted, fresh, drift }  -- existing tick-14 shape
    //   - cached            : { persisted, fresh: null, drift: null, recompute: 'cached' }
    //
    // The `recompute` echo lets a consumer detect at runtime which path
    // the server took (the route may treat unknown values as the
    // default; the echo confirms it). When `cached` is requested AND
    // the review has no persisted digest (legacy), the response carries
    // `persisted: null` (matches the default path) so the dashboard's
    // "legacy review" branch doesn't need a separate code path for
    // cached mode.
    //
    // Telemetry: the read-side drift counter only fires on the `fresh`
    // path. A cached read is intentionally an observability no-op (it
    // did not actually check for drift), so counting it would corrupt
    // the read-side stale rate. The `recompute` label could be added
    // later if a "how often does a dashboard request the cached path?"
    // signal becomes useful.
    //
    // Tick 16: `?slim=true` projection knob STRIPS the full sparse
    // bucket maps (byTag, byCategory, byAgent, byFile) from the
    // persisted + fresh digests on the wire. The top-N slices
    // (topTags, topCategories, topAgents, topFiles) plus totals
    // (total, totalsBySeverity) survive so a dashboard rendering ONLY
    // the ranked breakdowns can drop a large chunk of payload on
    // tag-heavy reviews (a corpus with 200 distinct tags previously
    // serialised 200 entries in `byTag` -- slim mode ships just the
    // top-10 slice).
    //
    // The drift report's per-bucket deltas (byTagDelta etc.) are NOT
    // stripped on slim mode -- they're already sparse (only changed
    // keys appear) and a dashboard rendering drift wants to know
    // which keys changed even if it doesn't render the full bucket
    // counts. The drift summary (totalDelta + bySeverityDelta +
    // hasDrift) is always preserved.
    //
    // Composes with cached: `?recompute=cached&slim=true` returns the
    // slimmed persisted with fresh + drift null (the cached mode's
    // existing shape, minus the full sparse maps).
    //
    // Tick 17: `?slim` also accepts a comma-separated allowlist of
    // field names to strip (e.g. `?slim=byTag,byFile`) so a consumer
    // can strip JUST the heaviest map(s) without losing the others.
    // Mirrors the tick-10 `?payloadFields=` projection on the
    // webhook-recent endpoint -- one parser shape across the route
    // surface. Valid field names: byTag, byAgent, byCategory, byFile.
    // Unknown names reject 400 so a typo doesn't silently widen the
    // projection. The boolean back-compat values (true / 1 / false /
    // 0) still work and stay the recommended sugar for "strip
    // everything".
    //
    // We do the parse manually rather than through Zod because the
    // field-list shape doesn't have a clean Zod refinement that's
    // worth the indirection -- the parseSlimDirective helper is
    // pure / exported and the test surface pins both arms.
    const queryParse = z
      .object({
        recompute: z.enum(['fresh', 'cached']).optional(),
        // Slim accepts any string here; the actual validation
        // (boolean sugar vs comma-list) happens in
        // parseSlimDirective so we can return a richer 400 message
        // than Zod's union error.
        slim: z.string().optional(),
        // Tick 20: pre-bucket filter knobs. Both passed through to
        // findingDigest verbatim; the digest's normaliser handles
        // clamping (minConfidence) / case-insensitive rejection
        // (severityThreshold). We accept a STRING here so a malformed
        // numeric (e.g. minConfidence=bogus) reaches the normaliser
        // which clamps to 0 (no filter) rather than rejecting -- the
        // route stays forgiving so a dashboard typo doesn't 400 the
        // whole panel. The resolved values are echoed in the response
        // so a CI gate can detect the typo.
        minConfidence: z.string().optional(),
        severityThreshold: z.string().optional(),
        // Tick 21: opt-in echo of the NORMALISED filter values
        // alongside the raw operator-supplied ones. By default the
        // route echoes the raw values verbatim (back-compat) so a
        // CI gate can detect a typo by comparing what was sent vs
        // what was echoed. The normalised echo is the dashboard's
        // need: render a "showing findings with confidence >= 1
        // (clamped from 1.5)" panel header without re-running the
        // digest's clamping logic in the browser.
        //
        // When set to a truthy value (case-insensitive 'true' / '1'
        // / 'yes'), the response gains two fields:
        //   - normalisedMinConfidence: number  (clamped value used)
        //   - normalisedSeverityThreshold: Severity | null
        //     (null when the raw value was unrecognised / absent)
        //
        // When absent / falsey / 'false' / '0' / 'no', the response
        // shape is unchanged from tick 20.
        normalisedEcho: z.string().optional(),
        // Tick 22: ?filterDropEcho=true|1|yes opts the consumer
        // into a `filterDropped: number` field alongside the
        // existing filter echoes. Surfaces the count of findings
        // dropped by the pre-bucket filters so a dashboard can
        // render "filtered 12 of 20" inline without hand-walking
        // `findings` or re-running findingDigest. The count comes
        // from `findingDigestWithFilterReport.droppedTotal` which
        // is already computed on the fresh arm; this flag just
        // exposes it on the wire. Default (absent / 'false' / '0'
        // / 'no') leaves the response shape unchanged. Boolean-
        // sugar parser mirrors normalisedEcho exactly (any string,
        // shared parseNormalisedEchoFlag-style parser).
        filterDropEcho: z.string().optional(),
      })
      .safeParse(req.query ?? {});
    if (!queryParse.success) {
      reply.code(400);
      return { error: 'BadQuery', issues: queryParse.error.flatten() };
    }
    const recomputeMode = queryParse.data.recompute ?? 'fresh';
    const slimDirective = parseSlimDirective(queryParse.data.slim);
    if (slimDirective.kind === 'invalid') {
      reply.code(400);
      return { error: 'BadQuery', message: slimDirective.message };
    }
    // Tick 20: resolve the pre-bucket filters. Both flow through the
    // digest's own normalisers so the server, the CLI, and the worker
    // share one filter contract. A non-numeric minConfidence (e.g.
    // ?minConfidence=bogus) coerces to NaN here and the normaliser
    // returns 0 (no filter). An unknown severityThreshold passes the
    // raw string to the normaliser which returns null (no filter).
    // Both raw values are echoed below so a dashboard / CI gate can
    // detect typos.
    const rawMinConfidence = queryParse.data.minConfidence;
    const rawSeverityThreshold = queryParse.data.severityThreshold;
    const minConfidence =
      rawMinConfidence === undefined ? undefined : Number(rawMinConfidence);
    const severityThreshold = rawSeverityThreshold as Severity | undefined;
    // Tick 21: ?normalisedEcho=true|1|yes opts the consumer into a
    // second echo of the NORMALISED filter values alongside the raw
    // ones. Useful for dashboards that want to render "showing
    // findings with confidence >= 1 (clamped from 1.5)" without
    // re-running the digest's normaliser in the browser. Default
    // (absent / 'false' / '0' / 'no') leaves the response shape
    // unchanged from tick 20 for back-compat. We use the dedicated
    // parseNormalisedEchoFlag helper so the same parsing contract
    // is shared with the test surface.
    const normalisedEcho = parseNormalisedEchoFlag(queryParse.data.normalisedEcho);
    // Tick 22: parse the new ?filterDropEcho flag with the same
    // boolean-sugar contract as normalisedEcho so a consumer that
    // already knows ?normalisedEcho=true / =1 / =yes can opt into
    // the drop-count echo the same way. Absent / falsy leaves the
    // response shape unchanged from tick 21.
    const filterDropEcho = parseNormalisedEchoFlag(queryParse.data.filterDropEcho);
    // Resolve the field set to strip. 'none' -> empty set (no
    // stripping); 'all' -> all four heavy fields; 'fields' -> the
    // explicit user-supplied subset.
    const fieldsToStrip: Set<SlimField> =
      slimDirective.kind === 'all'
        ? new Set(SLIM_FIELDS)
        : slimDirective.kind === 'fields'
          ? slimDirective.fields
          : new Set();
    // Boolean echo: `slim=true` whenever ANY stripping happened so
    // existing back-compat consumers that only check the boolean
    // see the right answer. `slimFields` is the canonical list of
    // fields actually stripped (always present, sorted for
    // determinism so two consumers see byte-identical responses).
    const slim = fieldsToStrip.size > 0;
    const slimFields = [...fieldsToStrip].sort();
    const rec = await store.get(params.data.id);
    if (!rec) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    if (recomputeMode === 'cached') {
      // Pure read of the persisted shape. No fresh recompute, no drift
      // calculation, no counter fire. The response shape mirrors the
      // fresh path with `fresh` + `drift` nulled so consumers can use
      // one schema regardless of mode.
      //
      // Tick 20: minConfidence / severityThreshold do NOT apply on the
      // cached path -- the persisted digest was already filtered (or
      // not) by the worker at write time, and re-filtering here would
      // produce a different shape than the dashboard / CLI / PR
      // comment header read. The filters are still echoed so a
      // consumer that mistakenly passed them with ?recompute=cached
      // can see they were inert (no-op on the cached arm).
      return {
        reviewId: rec.id,
        persisted: rec.digest
          ? slim
            ? slimDigestFields(rec.digest, fieldsToStrip)
            : rec.digest
          : null,
        fresh: null,
        drift: null,
        recompute: 'cached' as const,
        // Echo the slim mode so a consumer can verify the projection
        // was applied. `false` when slim was not passed -- consumers
        // that don't care can ignore the field.
        slim,
        // Tick 17: echo the resolved field list so a consumer can
        // confirm WHICH fields were stripped. Always present (empty
        // array when slim was not passed) so the shape stays uniform.
        slimFields,
        // Tick 20: echo the resolved pre-bucket filters. On cached
        // mode these are inert (no-op) so the echo serves as a
        // diagnostic: a consumer that sees the filter echoed but
        // the persisted shape unchanged knows the cached arm
        // skipped re-filtering.
        minConfidence: minConfidence === undefined ? null : minConfidence,
        severityThreshold:
          rawSeverityThreshold === undefined ? null : rawSeverityThreshold,
        // Tick 21: opt-in normalised echo. On the cached arm these
        // are STILL the resolved-as-if-applied values (the digest's
        // normaliser is pure -- it gives the same answer regardless
        // of whether the digest actually consumed them). Useful when
        // a dashboard wants to render "the operator asked for
        // confidence >= 1.5; we'd clamp to 1 if you used fresh
        // mode" alongside the cached result.
        ...(normalisedEcho
          ? {
              normalisedMinConfidence: normaliseDigestMinConfidence(minConfidence),
              normalisedSeverityThreshold:
                normaliseDigestSeverityThreshold(rawSeverityThreshold),
            }
          : {}),
        // Tick 22: opt-in filter-drop echo on the cached arm. On
        // cached, the drop count is the WORKER'S drop count (from
        // rec.filterReport at write time), NOT the query knobs'
        // count -- the cached arm doesn't re-filter (the persisted
        // digest carries whatever filter the worker applied). The
        // worker-side filter is in rec.filterReport.droppedTotal;
        // on a legacy review (pre-tick-22, no persisted filter
        // report) we fall back to a sensible synth: 0 when the
        // persisted digest equals findings.length (no drops),
        // otherwise (rec.findings.length - rec.digest.total)
        // which reconstructs the count even without the report.
        // filterInputTotal mirrors fresh-arm semantics:
        // rec.filterReport.inputTotal when present, else
        // rec.findings.length.
        ...(filterDropEcho
          ? rec.filterReport
            ? {
                filterDropped: rec.filterReport.droppedTotal,
                filterInputTotal: rec.filterReport.inputTotal,
              }
            : {
                filterDropped: Math.max(
                  0,
                  rec.findings.length - (rec.digest?.total ?? rec.findings.length),
                ),
                filterInputTotal: rec.findings.length,
              }
          : {}),
      };
    }
    // Match the worker's tick-12 / tick-13 cap choices so a dashboard
    // can compare persisted.topAgents / topCategories slices directly
    // against fresh.topAgents / topCategories without re-slicing. The
    // dashboard hotspot panel reads the persisted hotspots verbatim;
    // refreshing them here would mask a tag-rule change between the
    // worker and the recompute, so the fresh hotspots are intentionally
    // included for parity.
    //
    // Tick 20: pass through the operator-supplied minConfidence /
    // severityThreshold so a dashboard can show "all findings" vs
    // "filtered findings" via two round-trips with the same endpoint.
    // The fresh digest reflects the filters; the persisted is NOT
    // re-filtered (it carries whatever shape the worker wrote). The
    // drift computation runs on the filtered fresh vs the persisted,
    // so a drift report at a stricter threshold answers "would the
    // PR header change if we tightened the floor?" -- a useful
    // signal for a dashboard "preview filter" widget.
    //
    // Tick 21: use findingDigestWithFilterReport so we get the
    // `appliedFilters` bits in the same pass -- the dashboard
    // observability counter
    // `clawreview_review_digest_filter_applied_total{min_confidence,severity_threshold}`
    // fires below with those bits. Zero extra work vs the bare
    // findingDigest call (the wrapper is a thin pure helper).
    const filterReport = findingDigestWithFilterReport(rec.findings, {
      topCategories: 8,
      topAgents: 8,
      hotspots: true,
      minConfidence,
      severityThreshold,
    });
    const fresh = filterReport.digest;
    // Tolerate a legacy review (pre-tick-12) that never persisted a
    // digest. `computeDigestDrift` requires both sides; we synthesise
    // an empty persisted-shape so the drift surfaces as "every fresh
    // bucket is a positive delta", matching the empty-persisted
    // contract the aggregator test suite already pins.
    const persisted = rec.digest ?? findingDigest([], { hotspots: false });
    const drift = computeDigestDrift(persisted, fresh);
    // Fire the drift counter on the way out so an on-call sees the
    // stale-rate ratio across all /digest reads. The closed kind set
    // means cardinality is bounded at two regardless of traffic.
    //
    // Tick 21: ALSO fire the filter-applied counter so a dashboard
    // can chart "what fraction of /digest reads filter?" -- the
    // applied bits come from the filterReport we already computed,
    // so this is a single counter increment with two short labels.
    // Cached arm does NOT fire (it's higher up the function); only
    // the fresh recompute path bumps this counter, matching the
    // counter's documented contract.
    const metricsBundle = getMetrics({ service: 'clawreview-server' });
    observeReviewDigestDrift(metricsBundle, drift);
    observeReviewDigestFilterApplied(
      metricsBundle,
      filterReport.appliedFilters.minConfidence.applied,
      filterReport.appliedFilters.severityThreshold.applied,
    );
    return {
      reviewId: rec.id,
      // Echo `null` (not the synthesised empty) when the review had no
      // persisted digest, so the dashboard can render a "legacy
      // review, no persisted snapshot" hint instead of a misleading
      // "every bucket dropped to zero" banner.
      persisted: rec.digest
        ? slim
          ? slimDigestFields(rec.digest, fieldsToStrip)
          : rec.digest
        : null,
      fresh: slim ? slimDigestFields(fresh, fieldsToStrip) : fresh,
      drift,
      // Echo the resolved mode so a consumer can verify which path the
      // server took. Always 'fresh' on this branch.
      recompute: 'fresh' as const,
      // Tick 16: echo the slim mode too so a consumer can confirm the
      // projection. `false` when slim was not passed (back-compat).
      slim,
      // Tick 17: echo the resolved field list so a consumer can
      // confirm WHICH fields were stripped. Always present so the
      // shape stays uniform.
      slimFields,
      // Tick 20: echo the resolved pre-bucket filters so a CI gate
      // / dashboard can verify which filters actually applied. The
      // raw operator-supplied severityThreshold is echoed (not the
      // normalised value) so a typo / case-mismatch is detectable
      // by comparing what was sent vs what was echoed.
      minConfidence: minConfidence === undefined ? null : minConfidence,
      severityThreshold:
        rawSeverityThreshold === undefined ? null : rawSeverityThreshold,
      // Tick 21: opt-in normalised echo. When ?normalisedEcho=true,
      // the response carries the clamped / normalised values
      // alongside the raw ones. A dashboard can render "showing
      // findings with confidence >= 1 (clamped from 1.5)" without
      // re-running the digest's normaliser. On the fresh arm these
      // are the values the digest ACTUALLY used. We re-derive via
      // the same exported normalisers the digest itself calls so
      // there's exactly one source of truth.
      ...(normalisedEcho
        ? {
            normalisedMinConfidence: filterReport.appliedFilters.minConfidence.normalised,
            normalisedSeverityThreshold: filterReport.appliedFilters.severityThreshold.normalised,
          }
        : {}),
      // Tick 22: opt-in filter-drop echo. When ?filterDropEcho=true,
      // the response carries `filterDropped: number` so a dashboard
      // can render "filtered M of K" without re-walking findings
      // or running findingDigest twice. The count comes from
      // filterReport.droppedTotal which we already computed for
      // the appliedFilters bits, so the wire-side cost is one
      // extra integer. `inputTotal` is also surfaced for
      // symmetry: a dashboard shouldn't have to compute K = M + N
      // when the server already has it. On the fresh arm,
      // inputTotal is the length of `rec.findings` BEFORE the
      // filter; droppedTotal is `inputTotal - fresh.total`.
      ...(filterDropEcho
        ? {
            filterDropped: filterReport.droppedTotal,
            filterInputTotal: filterReport.inputTotal,
          }
        : {}),
    };
  });

  app.get('/api/reviews/:id/report.md', { preHandler: app.requireRole('readonly') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    const query = z
      .object({
        includeDismissed: z
          .union([z.literal('true'), z.literal('false')])
          .optional(),
        includeSuggestedPatches: z
          .union([z.literal('true'), z.literal('false')])
          .optional(),
      })
      .safeParse(req.query);
    if (!params.success || !query.success) {
      reply.code(400);
      return { error: 'BadInput' };
    }
    const rec = await store.get(params.data.id);
    if (!rec) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    const md = renderReviewReport(
      {
        reviewId: rec.id,
        owner: rec.owner,
        repo: rec.repo,
        prNumber: rec.prNumber,
        headSha: rec.headSha,
        baseSha: rec.baseSha,
        status: rec.status,
        createdAt: rec.createdAt,
        completedAt: rec.completedAt,
        durationMs: rec.durationMs,
        totalCostUsd: rec.totalCostUsd,
        agentExecutions: rec.agentExecutions.map((ex) => ({
          agent: ex.agent,
          status: ex.status,
          durationMs: ex.durationMs,
          findings: ex.findings.length,
          error: ex.error,
        })),
      },
      rec.findings,
      {
        includeDismissed: query.data.includeDismissed === 'true',
        includeSuggestedPatches: query.data.includeSuggestedPatches !== 'false',
      },
    );
    reply.header('content-type', 'text/markdown; charset=utf-8');
    reply.header(
      'content-disposition',
      `attachment; filename="clawreview-${rec.owner}-${rec.repo}-${rec.prNumber}.md"`,
    );
    return md;
  });

  app.get('/api/reviews/:id/sarif', { preHandler: app.requireRole('readonly') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    if (!params.success) {
      reply.code(400);
      return { error: 'BadInput' };
    }
    const rec = await store.get(params.data.id);
    if (!rec) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    // Use only open findings in the SARIF export so dismissed findings
    // don't keep failing downstream code-scanning gates after a human
    // explicitly accepted them.
    const open = rec.findings.filter((f) => f.state === 'open');
    const aggregated = aggregate(open, { threshold: 'nit' });
    const log = toSarif(aggregated, {
      commitSha: rec.headSha,
      repositoryUri: `https://github.com/${rec.owner}/${rec.repo}`,
    });
    reply.header('content-type', 'application/sarif+json');
    reply.header(
      'content-disposition',
      `attachment; filename="clawreview-${rec.owner}-${rec.repo}-${rec.prNumber}.sarif.json"`,
    );
    return log;
  });

  app.get('/api/reviews/:id/junit.xml', { preHandler: app.requireRole('readonly') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    if (!params.success) {
      reply.code(400);
      return { error: 'BadInput' };
    }
    const rec = await store.get(params.data.id);
    if (!rec) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    const open = rec.findings.filter((f) => f.state === 'open');
    const xml = toJUnitXml(open, {
      suiteName: `clawreview/${rec.owner}/${rec.repo}#${rec.prNumber}`,
      timestamp: rec.completedAt ?? rec.createdAt,
    });
    reply.header('content-type', 'application/xml; charset=utf-8');
    reply.header(
      'content-disposition',
      `attachment; filename="clawreview-${rec.owner}-${rec.repo}-${rec.prNumber}.junit.xml"`,
    );
    return xml;
  });

  app.get('/api/reviews/:id/findings.csv', { preHandler: app.requireRole('readonly') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    const query = z
      .object({
        includeDismissed: z
          .union([z.literal('true'), z.literal('false')])
          .optional(),
      })
      .safeParse(req.query);
    if (!params.success || !query.success) {
      reply.code(400);
      return { error: 'BadInput' };
    }
    const rec = await store.get(params.data.id);
    if (!rec) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    const includeDismissed = query.data.includeDismissed === 'true';
    const rows = includeDismissed
      ? rec.findings
      : rec.findings.filter((f) => f.state === 'open');
    const csv = toCsv(rows);
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header(
      'content-disposition',
      `attachment; filename="clawreview-${rec.owner}-${rec.repo}-${rec.prNumber}.csv"`,
    );
    return csv;
  });

  const FindingActionSchema = z.object({
    action: z.enum(['dismiss', 'reopen']),
    reason: z.string().max(280).optional(),
  });

  const BulkFindingSchema = z.object({
    action: z.enum(['dismiss', 'reopen']),
    reason: z.string().max(280).optional(),
    filter: z
      .object({
        severities: z.array(z.enum(['critical', 'high', 'medium', 'low', 'nit'])).optional(),
        categories: z.array(z.string().min(1).max(64)).optional(),
        agents: z.array(z.string().min(1).max(64)).optional(),
        files: z.array(z.string().min(1).max(512)).optional(),
      })
      .default({}),
  });

  /**
   * Tick 23: GET /api/reviews/:id/filter-report
   *
   * Lightweight, single-purpose endpoint returning ONLY the persisted
   * `PersistedFilterReport` shape (or a 404 when the review predates
   * tick 22). Pair-of-three with /api/reviews/:id (full DTO) and
   * /api/reviews/:id/digest (drift snapshot):
   *
   *   - /api/reviews/:id              -- everything; carries findings[],
   *                                       digest, filterReport, executions.
   *                                       Heavy for tag-heavy / large reviews.
   *   - /api/reviews/:id/digest       -- digest + drift, no findings.
   *                                       Lighter; for the "is it stale?"
   *                                       banner.
   *   - /api/reviews/:id/filter-report -- JUST the filter report
   *                                       (appliedFilters, inputTotal,
   *                                       droppedTotal). Smallest payload
   *                                       on the wire; for the dashboard
   *                                       "filtered N of M" badge / a CI
   *                                       gate that ONLY needs the drop
   *                                       count.
   *
   * Default response shape mirrors `PersistedFilterReport`:
   *   {
   *     reviewId, inputTotal, droppedTotal,
   *     appliedFilters: { minConfidence: { raw, normalised, applied },
   *                       severityThreshold: { raw, normalised, applied },
   *                       any },
   *   }
   *
   * `?slim=true` (default false) collapses the verbose `appliedFilters`
   * object to a single `applied: boolean` flag (the `any` value) so a
   * dashboard "filtered N of M" badge that doesn't care WHICH filter
   * fired gets the smallest possible payload. The `applied` field is
   * the canonical name (matches the inner field) so a consumer
   * can write `body.applied` regardless of mode -- on the slim path
   * it's the top-level boolean; on the full path it's
   * `body.appliedFilters.any` (we also surface a top-level `applied`
   * on the full path for ergonomic parity, mirroring the digest
   * `slim` echo pattern).
   *
   * 404 when:
   *   - The review id is unknown.
   *   - The review exists but has no persisted filter report (legacy
   *     pre-tick-22 completes / failed reviews). The 404 distinguishes
   *     from a 200 with empty filterReport so a dashboard's "no data"
   *     branch is explicit (mirrors the SARIF endpoint pattern). The
   *     dashboard can fall back to /api/reviews/:id which echoes
   *     filterReport=null on the same shape.
   *
   * Auth: readonly (same as /api/reviews/:id).
   */
  app.get(
    '/api/reviews/:id/filter-report',
    { preHandler: app.requireRole('readonly') },
    async (req, reply) => {
      // Tick 24: start the latency clock at the top so the per-shape
      // histogram captures the full route-handler work (param parse +
      // query parse + store.get + body build). Only observed on the
      // 200 path -- 404 arms (NotFound / NoFilterReport) are
      // deliberately excluded so the histogram reflects actual
      // persisted-shape reads and isn't biased by 404 lookup time.
      const startedAt = performance.now();
      const store = getReviewStore();
      const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
      if (!params.success) {
        reply.code(400);
        return { error: 'BadInput' };
      }
      // Reuse parseNormalisedEchoFlag's boolean-sugar contract so this
      // endpoint accepts the same `?slim=true|1|yes` / `?slim=false|0|no`
      // shapes a consumer already knows from the digest route.
      //
      // Tick 24: `?fields=appliedFilters,inputTotal,droppedTotal,applied`
      // ALLOWLIST projection -- mirrors /digest's ?slim field-list. A
      // dashboard panel that only needs `droppedTotal` can request
      // JUST that field and ship the smallest possible payload. The
      // allowlist is mutually exclusive with ?slim because the two
      // projection modes target different use cases (?slim = collapse
      // the verbose appliedFilters; ?fields = arbitrary subset). A
      // request that sets both rejects 400 with a clear hint.
      const queryParse = z
        .object({ slim: z.string().optional(), fields: z.string().optional() })
        .safeParse(req.query ?? {});
      if (!queryParse.success) {
        reply.code(400);
        return { error: 'BadQuery', issues: queryParse.error.flatten() };
      }
      const slim = parseNormalisedEchoFlag(queryParse.data.slim);
      const fieldsParse = parseFilterReportFields(queryParse.data.fields);
      if (fieldsParse.kind === 'invalid') {
        reply.code(400);
        return { error: 'BadQuery', issues: fieldsParse.message };
      }
      const fields = fieldsParse.kind === 'ok' ? fieldsParse.fields : null;
      // Mutex: ?slim + ?fields targets two different projection modes;
      // combining them would force the route to negotiate semantics
      // ("which wins?") that have no clean answer. Reject loudly so
      // an operator picks one mode.
      if (slim && fields !== null) {
        reply.code(400);
        return {
          error: 'BadQuery',
          issues:
            '?slim and ?fields are mutually exclusive (pick one projection mode)',
        };
      }
      const rec = await store.get(params.data.id);
      if (!rec) {
        reply.code(404);
        return { error: 'NotFound' };
      }
      if (!rec.filterReport) {
        // Legacy review (pre-tick-22) -- no persisted filter report.
        // 404 keeps the dashboard's "no data" branch explicit; the
        // dashboard can fall back to /api/reviews/:id?filter-report
        // pattern which surfaces filterReport=null.
        reply.code(404);
        return { error: 'NoFilterReport', reviewId: rec.id };
      }
      const fr = rec.filterReport;
      // Tick 23: fire the read counter so a dashboard can see "how
      // often does each filter-report consumer use slim vs full?".
      // We fire BEFORE building the response body so a mid-render
      // exception doesn't leak a phantom count -- but the inc is
      // safe to fire even if we return early (the body shape is
      // pre-determined by the slim bit).
      //
      // Note: when ?fields is in play the shape label is still
      // 'full' (the field-list projection is a sub-selection of the
      // full shape, not a separate projection mode). This keeps the
      // counter / histogram cardinality at 2.
      const metricsBundle = getMetrics({ service: 'clawreview-server' });
      observeReviewFilterReportRead(metricsBundle, slim);
      // Tick 27: fire the per-projection-mode counter alongside the
      // tick-23 per-shape counter. The two answer orthogonal
      // questions (shape = response body shape; projection = which
      // mode the operator requested) and reconcile per request --
      // a dashboard joining them can attribute traffic precisely.
      observeReviewFilterReportReadProjection(metricsBundle, slim, fields !== null);
      let body: Record<string, unknown>;
      if (slim) {
        body = {
          reviewId: rec.id,
          inputTotal: fr.inputTotal,
          droppedTotal: fr.droppedTotal,
          // Single boolean replaces the verbose appliedFilters object
          // on slim mode -- a "filtered N of M" badge only needs to
          // know whether ANY filter fired, not which one.
          applied: fr.appliedFilters.any,
          slim: true,
        };
      } else {
        const fullBody: Record<string, unknown> = {
          reviewId: rec.id,
          inputTotal: fr.inputTotal,
          droppedTotal: fr.droppedTotal,
          appliedFilters: fr.appliedFilters,
          // Surface `applied` at the top level too so a consumer that
          // wants the single bit can read it without descending into
          // appliedFilters.any -- matches the slim path's shape so
          // dashboards have ONE name to bind regardless of mode.
          applied: fr.appliedFilters.any,
          slim: false,
        };
        // Tick 24: apply the ?fields allowlist if present. reviewId
        // and slim are ALWAYS preserved (they're consumer-facing
        // identifiers, not data fields); the projection only governs
        // the data fields. fields echo on the response so a consumer
        // can audit what arrived.
        if (fields !== null) {
          body = projectFilterReportFields(fullBody, fields);
          body['fields'] = fields;
        } else {
          body = fullBody;
        }
      }
      // Tick 24: observe the per-shape latency right before returning
      // so the histogram captures the full request->response path.
      // Same fire discipline as the counter: 200 only.
      observeReviewFilterReportReadDuration(
        metricsBundle,
        slim,
        (performance.now() - startedAt) / 1000,
      );
      return body;
    },
  );

  app.post('/api/reviews/:id/findings/bulk', { preHandler: app.requireRole('operator') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    const body = BulkFindingSchema.safeParse(req.body);
    if (!params.success || !body.success) {
      reply.code(400);
      return { error: 'BadInput', issues: body.success ? undefined : body.error.flatten() };
    }
    const result = await store.bulkFindingAction(
      params.data.id,
      body.data.action,
      body.data.filter,
      body.data.reason,
    );
    if (!result) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    return { ok: true, ...result };
  });

  app.post('/api/findings/:id', { preHandler: app.requireRole('operator') }, async (req, reply) => {
    const store = getReviewStore();
    const params = z.object({ id: z.string().min(1) }).safeParse(req.params);
    const body = FindingActionSchema.safeParse(req.body);
    if (!params.success || !body.success) {
      reply.code(400);
      return { error: 'BadInput' };
    }
    const updated = await store.findingAction(params.data.id, body.data.action, body.data.reason);
    if (!updated) {
      reply.code(404);
      return { error: 'NotFound' };
    }
    return { ok: true, finding: { id: updated.id, state: updated.state } };
  });
}

function toReviewListDto(r: Awaited<ReturnType<ReturnType<typeof getReviewStore>['get']>> & object) {
  return {
    id: r.id,
    installationId: r.installationId,
    owner: r.owner,
    repo: r.repo,
    prNumber: r.prNumber,
    headSha: r.headSha,
    status: r.status,
    createdAt: r.createdAt,
    completedAt: r.completedAt,
    durationMs: r.durationMs,
    totalFindings: r.totalFindings,
    openFindings: r.findings.filter((f) => f.state === 'open').length,
    totalCostUsd: r.totalCostUsd,
  };
}

function toReviewDetailDto(r: Awaited<ReturnType<ReturnType<typeof getReviewStore>['get']>> & object) {
  return {
    ...toReviewListDto(r),
    baseSha: r.baseSha,
    error: r.error,
    commentId: r.commentId,
    checkRunId: r.checkRunId,
    agentExecutions: r.agentExecutions.map((ex) => ({
      agent: ex.agent,
      status: ex.status,
      durationMs: ex.durationMs,
      findings: ex.findings.length,
      error: ex.error,
    })),
    findings: r.findings,
    // Worker-persisted findingDigest. Surfaced verbatim so the dashboard
    // detail page can render the same totalsBySeverity / byCategory /
    // byAgent / topFiles / topAgents / topCategories the PR comment
    // header showed, without re-walking `findings`. `null` (rather
    // than omitted) when a legacy review has no persisted digest so a
    // dashboard's "has counts?" check is just `digest !== null`
    // instead of `digest !== undefined && digest !== null`.
    digest: r.digest ?? null,
    // Tick 22: worker-persisted filter-application report (sans
    // embedded digest -- that's on `digest` above; redundant copy
    // would balloon the wire payload). Surfaces appliedFilters +
    // inputTotal + droppedTotal so a dashboard can render "this
    // review's snapshot dropped 12 of 20 findings via
    // min_confidence >= 0.6" without a second round-trip. `null`
    // on legacy reviews (pre-tick-22) so the dashboard's "has
    // filter report?" check is uniform with the digest pattern.
    filterReport: r.filterReport ?? null,
  };
}

/**
 * Strip the full sparse bucket maps from a `FindingDigest` for the
 * tick-16 `?slim=true` projection on `/api/reviews/:id/digest`.
 *
 * Removed (heavy):
 *   - byCategory      -- can be hundreds of entries on tag-heavy reviews
 *   - byAgent         -- one entry per agent; small but redundant with topAgents
 *   - byFile          -- one entry per file touched; the heaviest field
 *   - byTag           -- one entry per distinct tag; second-heaviest
 *
 * Preserved (light + dashboard-useful):
 *   - total                                                       (single number)
 *   - totalsBySeverity                                            (5 keys, fixed)
 *   - topFiles / topAgents / topCategories / topTags              (capped slices)
 *   - hotspots                                                    (already capped)
 *
 * The rationale: a dashboard rendering "top breakdowns + drift" only
 * needs the ranked slices, never the full bucket maps. The full maps
 * are still available via `?slim=false` (default) for any consumer
 * that actually walks them (e.g. an export tool dumping every tag
 * bucket to CSV).
 *
 * The function returns a NEW object so the persisted digest is never
 * mutated -- consumers that hold a reference to `rec.digest` still
 * see the full shape.
 *
 * Pure; exported via the route file's barrel so the test suite can
 * pin the contract without injecting a fake digest through Fastify.
 */
export function slimDigest<T extends { total: number; totalsBySeverity: unknown }>(digest: T): {
  total: T['total'];
  totalsBySeverity: T['totalsBySeverity'];
  topFiles?: unknown;
  topAgents?: unknown;
  topCategories?: unknown;
  topTags?: unknown;
  hotspots?: unknown;
} {
  // Cast through unknown so the helper accepts any FindingDigest-like
  // shape (it only reads the documented fields; legacy digests
  // missing topTags / hotspots are tolerated).
  const d = digest as unknown as Record<string, unknown>;
  const slim: Record<string, unknown> = {
    total: d.total,
    totalsBySeverity: d.totalsBySeverity,
  };
  // Top-N slices: include when present so a legacy digest (missing
  // topTags) doesn't get a synthetic empty array.
  if (d.topFiles !== undefined) slim.topFiles = d.topFiles;
  if (d.topAgents !== undefined) slim.topAgents = d.topAgents;
  if (d.topCategories !== undefined) slim.topCategories = d.topCategories;
  if (d.topTags !== undefined) slim.topTags = d.topTags;
  if (d.hotspots !== undefined) slim.hotspots = d.hotspots;
  return slim as ReturnType<typeof slimDigest<T>>;
}

/**
 * Heavy bucket field names eligible for the tick-17 `?slim=<list>`
 * targeted projection. Sorted in alphabetical order for a stable
 * `slimFields` echo on the response.
 *
 * Frozen + exported as a tuple so a consumer (dashboard, test) can
 * iterate the canonical set without hard-coding the literal list.
 * Adding a new heavy field requires extending both the tuple AND
 * `slimDigestFields` -- centralising the list catches the omission
 * via TypeScript's exhaustiveness check.
 */
export const SLIM_FIELDS = ['byAgent', 'byCategory', 'byFile', 'byTag'] as const;
export type SlimField = (typeof SLIM_FIELDS)[number];

/**
 * Outcome of parsing the `?slim=<value>` query parameter.
 *
 *   - `'none'`     -- absent / `false` / `0` (default). No fields stripped.
 *   - `'all'`      -- `true` / `1` sugar. All heavy maps stripped (tick 16 contract).
 *   - `'fields'`   -- explicit comma-separated allowlist. The `fields`
 *                     Set carries the resolved field names; the route
 *                     echoes them under `slimFields`.
 *   - `'invalid'`  -- malformed input. The route returns HTTP 400
 *                     with `message` so a client can correct the typo.
 *
 * Pure / exported so the test surface can pin every error path
 * without driving the Fastify route.
 */
export type SlimDirective =
  | { kind: 'none' }
  | { kind: 'all' }
  | { kind: 'fields'; fields: Set<SlimField> }
  | { kind: 'invalid'; message: string };

/**
 * Parse the `?slim=<value>` query parameter into a `SlimDirective`.
 *
 * Accepted shapes:
 *   - absent (undefined / empty string / pure-whitespace)  -> 'none'
 *   - 'true', '1', '*', 'all'                              -> 'all'
 *                                                            (tick 19: `*` / `all` aliases)
 *   - 'false', '0', 'none'                                 -> 'none'
 *                                                            (tick 19: `none` alias)
 *   - comma-separated subset of SLIM_FIELDS                -> 'fields'
 *                                                            (tick 17 allowlist)
 *   - comma-separated `-<field>` entries                   -> 'fields'
 *                                                            (tick 18 deny-list: strip
 *                                                            every field EXCEPT the
 *                                                            named ones)
 *
 * The boolean sugar (`true`/`1`/`false`/`0`) stays the recommended
 * shape for "strip everything" / "strip nothing" so existing
 * dashboards / curl pipelines keep working unchanged. The fields-list
 * shape is the new tick-17 surface for partial stripping; the
 * minus-prefix variant (tick 18) is the deny-list complement so a
 * caller can say "strip everything EXCEPT these heavy maps I still
 * need" -- mirrors `presets diff --only-fields` (allowlist) vs
 * `--exclude-fields` (deny-list) on the CLI surface.
 *
 * Validation rules on the fields-list arm:
 *   - case-insensitive matching against SLIM_FIELDS (we accept
 *     `bytag` and `byTag` symmetrically -- URL-case is often
 *     mangled by tooling) but the resolved Set always carries the
 *     canonical camelCase form (matches the digest field key).
 *   - duplicate names dedupe silently (the Set drops them).
 *   - an unknown field name rejects with an enumerated 'invalid'
 *     message so the operator sees which name was wrong.
 *   - an empty intermediate entry (`?slim=byTag,,byFile`) rejects --
 *     it's almost always a forgotten name and silently widening
 *     the projection would mask the typo.
 *   - whitespace around names is trimmed.
 *
 * Validation rules on the minus-prefix deny-list arm (tick 18):
 *   - ALL entries must carry the `-` prefix; a mixed list
 *     (`-byTag,byFile`) rejects because the resolution is
 *     ambiguous -- does the operator mean "everything except byTag,
 *     and ALSO include byFile" or "strip byFile and KEEP byTag"?
 *     Refuse loudly so a typo doesn't silently widen / narrow the
 *     projection.
 *   - Bare `-` (with no field name after the prefix) rejects.
 *   - Otherwise the resolved Set is `SLIM_FIELDS \ <named>` --
 *     i.e. strip every heavy map that wasn't named after the prefix.
 *
 * Pure (no mutation, no side effects).
 */
export function parseSlimDirective(raw: string | undefined): SlimDirective {
  if (raw === undefined) return { kind: 'none' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: 'none' };
  // Boolean sugar (case-insensitive matches the existing tick-16
  // back-compat -- we accept `True` / `TRUE` too because URL params
  // sometimes come through capitalised).
  //
  // Tick 19: extend the "strip everything" / "strip nothing" arm
  // with shell-glob / keyword sugar so dashboards that round-trip
  // the slim value through a CLI tool using `*` (glob convention)
  // or `all` / `none` (keyword convention) get the same result a
  // boolean would. The four shapes are exact aliases:
  //   - 'true'  / '1' / '*' / 'all'    -> 'all'  (strip every heavy map)
  //   - 'false' / '0' / 'none'         -> 'none' (strip nothing)
  // We do NOT accept `*` as a comma-list entry (`?slim=*,byTag` rejects
  // because the resolution would be ambiguous -- does the operator mean
  // "strip everything AND byTag" which is a no-op, or "strip everything
  // EXCEPT byTag" which is the inverse?). The star / all / none aliases
  // are only valid as standalone values.
  const lower = trimmed.toLowerCase();
  if (lower === 'true' || lower === '1' || lower === '*' || lower === 'all') {
    return { kind: 'all' };
  }
  if (lower === 'false' || lower === '0' || lower === 'none') {
    return { kind: 'none' };
  }
  // Fields-list arm.
  const parts = trimmed.split(',').map((s) => s.trim());
  // Reject empty intermediate entries: a stray comma usually means a
  // forgotten name (mirrors parseChain in the CLI's presets module).
  if (parts.some((p) => p.length === 0)) {
    return {
      kind: 'invalid',
      message: `?slim has an empty entry (likely a stray comma); got '${trimmed}'`,
    };
  }
  // Tick 19: reject `*` / `all` / `none` appearing inside a comma-list
  // (they're standalone aliases, not field names). Without this guard,
  // `?slim=*,byTag` would fall through to the canonical-by-lower
  // lookup, fail with "unknown field '*'", and surface a confusing
  // error. Catch it here with a hint about the standalone usage.
  for (const p of parts) {
    const lp = p.toLowerCase();
    if (lp === '*' || lp === 'all' || lp === 'none') {
      return {
        kind: 'invalid',
        message:
          `?slim alias '${p}' must be used standalone (not in a comma list); ` +
          `got '${trimmed}'`,
      };
    }
  }
  // Tick 18: detect minus-prefix entries. If ANY entry carries the
  // prefix, we're in deny-list mode; if NONE do, we're in the legacy
  // allowlist arm; a mix rejects (the resolution would be ambiguous).
  const hasMinusPrefix = parts.some((p) => p.startsWith('-'));
  const allMinusPrefix = parts.every((p) => p.startsWith('-'));
  if (hasMinusPrefix && !allMinusPrefix) {
    return {
      kind: 'invalid',
      message:
        `?slim mixes deny-list (-<field>) and allowlist (<field>) entries; ` +
        `use one form or the other (got '${trimmed}')`,
    };
  }
  // Case-insensitive field lookup. Build an index of canonical names
  // so the resolved Set always carries the camelCase form regardless
  // of how the URL was capitalised.
  const canonicalByLower = new Map<string, SlimField>();
  for (const f of SLIM_FIELDS) canonicalByLower.set(f.toLowerCase(), f);
  if (allMinusPrefix) {
    // Deny-list arm: collect named fields (strip the prefix first),
    // then resolve the strip set as SLIM_FIELDS minus those.
    const keep = new Set<SlimField>();
    for (const part of parts) {
      const after = part.slice(1).trim();
      if (after.length === 0) {
        return {
          kind: 'invalid',
          message:
            `?slim has a bare '-' (missing field name after the prefix); got '${trimmed}'`,
        };
      }
      const canonical = canonicalByLower.get(after.toLowerCase());
      if (!canonical) {
        return {
          kind: 'invalid',
          message: `?slim has unknown field '${after}'; valid: ${SLIM_FIELDS.join(', ')}`,
        };
      }
      keep.add(canonical);
    }
    const fields = new Set<SlimField>();
    for (const f of SLIM_FIELDS) {
      if (!keep.has(f)) fields.add(f);
    }
    return { kind: 'fields', fields };
  }
  // Allowlist arm (tick 17).
  const fields = new Set<SlimField>();
  for (const part of parts) {
    const canonical = canonicalByLower.get(part.toLowerCase());
    if (!canonical) {
      return {
        kind: 'invalid',
        message: `?slim has unknown field '${part}'; valid: ${SLIM_FIELDS.join(', ')}`,
      };
    }
    fields.add(canonical);
  }
  return { kind: 'fields', fields };
}

/**
 * Strip a specified subset of heavy bucket maps from a digest. The
 * tick-17 generalisation of `slimDigest` -- where the original
 * stripped ALL four heavy maps unconditionally, this one strips only
 * the fields named in `toStrip`.
 *
 *   - `toStrip` empty            -> digest passes through unchanged
 *                                   (saves an unnecessary copy on the
 *                                   `?slim=false` / absent path).
 *   - `toStrip` has every field  -> equivalent to the original
 *                                   `slimDigest` (tick-16 back-compat).
 *   - `toStrip` has a subset     -> only those fields are stripped.
 *
 * Pure: returns a new object; never mutates the input digest.
 * Tolerates legacy digests missing topTags / hotspots / etc. (the
 * helper reads only the documented fields and copies what's present).
 */
export function slimDigestFields<T extends object>(
  digest: T,
  toStrip: Set<SlimField>,
): Record<string, unknown> {
  if (toStrip.size === 0) return Object.fromEntries(Object.entries(digest));
  const out: Record<string, unknown> = {};
  // Copy every key EXCEPT those in toStrip. Iterating the source
  // means we preserve legacy / forward-compatible keys (a digest
  // that grows a new field doesn't need a helper update unless the
  // field is meant to be strippable).
  for (const [k, v] of Object.entries(digest)) {
    if (toStrip.has(k as SlimField)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Tick 21: parse the `?normalisedEcho=<value>` query parameter into
 * a boolean opt-in for the normalised-filter echo on
 * /api/reviews/:id/digest.
 *
 * Accepted shapes (case-insensitive on the truthy side; mirrors the
 * boolean sugar that `parseSlimDirective` accepts so a dashboard
 * pipeline doesn't have to learn two parsing rules for the same
 * route):
 *
 *   - undefined / '' / 'false' / '0' / 'no'  -> false (default)
 *   - 'true' / '1' / 'yes'                   -> true
 *   - anything else                          -> false (forgiving)
 *
 * Forgiving rather than rejecting because the route's filter-echo
 * arms (`minConfidence`, `severityThreshold`) are themselves
 * forgiving on typos -- accepting a typo'd `?normalisedEcho=true!`
 * as false matches the route's overall "don't 400 the whole panel
 * because of a dashboard typo" stance. A consumer that wanted strict
 * validation can spot the failure by checking that
 * `normalisedMinConfidence` is absent from the response body.
 *
 * Pure / exported so the test surface can pin every arm without
 * driving the Fastify route.
 */
export function parseNormalisedEchoFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  return trimmed === 'true' || trimmed === '1' || trimmed === 'yes';
}

/**
 * Tick 24: closed set of allowlistable field names for the
 * `/api/reviews/:id/filter-report?fields=` query parameter.
 *
 * Single source of truth for the field names a consumer can request.
 * Adding a new field here is a one-line change; forgetting to add it
 * to the helper would surface as a parse error at runtime so the
 * route never silently returns a partially-projected body.
 *
 * Note: `reviewId`, `slim`, and `fields` are NEVER controllable via
 * the allowlist -- they're consumer-facing identifiers and projection
 * metadata that the route always preserves. Only the data fields
 * listed here are subject to the allowlist.
 */
export const FILTER_REPORT_FIELDS = [
  'appliedFilters',
  'inputTotal',
  'droppedTotal',
  'applied',
] as const;
export type FilterReportField = (typeof FILTER_REPORT_FIELDS)[number];

/**
 * Tick 24: outcome of parsing `?fields=<csv>` for the filter-report
 * route. Mirrors `SlimDirective`'s discriminated-union shape so the
 * route can decide between "absent / use full body", "apply
 * projection", and "reject with 400" without ambiguity.
 *
 *   - `'absent'`  -- the query param wasn't present (or was empty
 *                    after trim). Route returns the full body.
 *   - `'ok'`      -- a valid comma-separated subset. `fields` carries
 *                    the resolved canonical field names (sorted /
 *                    deduped) so the route's echo on the response is
 *                    stable across input orderings.
 *   - `'invalid'` -- typo / empty entry / unknown name. Route 400s
 *                    with `message` so the operator can fix it.
 */
export type FilterReportFieldsDirective =
  | { kind: 'absent' }
  | { kind: 'ok'; fields: FilterReportField[] }
  | { kind: 'invalid'; message: string };

/**
 * Tick 24: parse `?fields=appliedFilters,inputTotal,droppedTotal,applied`
 * into a `FilterReportFieldsDirective`.
 *
 * Validation rules (mirrors `parseSlimDirective`'s field-list arm so
 * an operator who knows /digest's projection contract knows this one
 * too):
 *   - undefined / empty / pure-whitespace  -> 'absent'
 *   - case-insensitive matching against FILTER_REPORT_FIELDS so URL-
 *     case mangling tools (some browsers normalise) still work.
 *   - duplicate names dedupe silently.
 *   - an unknown field name rejects with an enumerated 'invalid'
 *     message listing the valid set.
 *   - an empty intermediate entry (`?fields=appliedFilters,,inputTotal`)
 *     rejects -- a stray comma is almost always a forgotten name and
 *     silently widening the projection would mask the typo.
 *   - whitespace around names is trimmed.
 *   - the resolved `fields` array is sorted (canonical-order) so the
 *     response echo is stable regardless of input ordering -- a
 *     dashboard that depends on the echo for caching doesn't get
 *     spurious cache busts because of input reordering.
 *
 * Tick 25: deny-list / minus-prefix form.
 *   - Every entry starting with `-` flips the parser into deny-list
 *     mode: the resolved set is FILTER_REPORT_FIELDS minus the named
 *     fields. Use case: "give me everything EXCEPT appliedFilters"
 *     without enumerating the rest (matches /digest's tick-18 ?slim
 *     deny-list contract).
 *   - Mixed (some entries with `-`, some without) rejects with a
 *     clear "use one form or the other" message -- the resolution
 *     would be ambiguous (does `-appliedFilters,inputTotal` mean
 *     "drop appliedFilters AND keep inputTotal" which is fine, or
 *     "drop appliedFilters then add inputTotal back" which would
 *     duplicate the deny path?). Refuse loudly.
 *   - Bare `-` (no field name after the prefix) rejects.
 *   - Deny-naming all four fields collapses to an empty resolved
 *     set (strip everything), which the route still honours: the
 *     projection drops every data field, leaving reviewId / slim /
 *     fields-echo (back-compat with the allowlist arm's behaviour
 *     for an empty-after-projection body).
 *
 * Tick 26: shell-glob / keyword star sugar (mirror of /digest's
 * tick-19 ?slim alias arm).
 *   - `*` / `all`     -> all four fields (equivalent to absent ?fields,
 *                        but explicit so a dashboard that wants to
 *                        round-trip "the user picked everything"
 *                        through a CLI tool has a stable representation).
 *   - `none`          -> empty resolved set (strip every data field;
 *                        same effect as deny-listing all four names
 *                        but reads cleaner in URL).
 *   - Case-insensitive (`*` is literal; `ALL` / `All` / `None` /
 *     `NONE` accepted).
 *   - Standalone-only -- mixing in a comma list (`?fields=*,inputTotal`
 *     or `?fields=appliedFilters,none`) rejects because the
 *     resolution is ambiguous (does the operator mean "all AND
 *     inputTotal" which is a no-op duplicate, or "all EXCEPT
 *     inputTotal" which is the inverse?). Refuse loudly with the
 *     same hint /digest's ?slim aliases use.
 *
 * Pure: no mutation, no side effects.
 */
export function parseFilterReportFields(raw: string | undefined): FilterReportFieldsDirective {
  if (raw === undefined) return { kind: 'absent' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: 'absent' };
  // Tick 26: standalone star / keyword aliases. Check BEFORE splitting
  // on comma so a typo'd `?fields=*` doesn't enter the comma path and
  // surface a confusing "unknown field '*'" error. The lowercase
  // compare matches /digest's ?slim contract (tick 19).
  const lower = trimmed.toLowerCase();
  if (lower === '*' || lower === 'all') {
    // All four data fields -- equivalent to absent ?fields, but
    // surfacing the alias explicitly lets a dashboard round-trip
    // "user picked everything" through the URL without dropping
    // the parameter entirely.
    return { kind: 'ok', fields: [...FILTER_REPORT_FIELDS] };
  }
  if (lower === 'none') {
    // Empty resolved set -- the route projection drops every data
    // field, leaving reviewId / slim / fields-echo (matches the
    // deny-all-fields behaviour from the deny-list arm). Use case:
    // a "just give me the identifier" badge.
    return { kind: 'ok', fields: [] };
  }
  const parts = trimmed.split(',').map((s) => s.trim());
  if (parts.some((p) => p.length === 0)) {
    return {
      kind: 'invalid',
      message: `?fields has an empty entry (likely a stray comma); got '${trimmed}'`,
    };
  }
  // Tick 26: reject the aliases appearing inside a comma list
  // (they're standalone-only). Without this guard, `?fields=*,inputTotal`
  // would fall through to the canonical-by-lower lookup, fail with
  // "unknown field '*'", and surface a confusing error. Catch it
  // here with a hint about the standalone usage -- mirrors
  // parseSlimDirective's tick-19 contract.
  for (const p of parts) {
    const lp = p.toLowerCase();
    if (lp === '*' || lp === 'all' || lp === 'none') {
      return {
        kind: 'invalid',
        message:
          `?fields alias '${p}' must be used standalone (not in a comma list); ` +
          `got '${trimmed}'`,
      };
    }
  }
  // Tick 25: detect minus-prefix entries. If ANY entry carries the
  // prefix, we're in deny-list mode; if NONE do, we're in the legacy
  // allowlist arm; a mix rejects (the resolution would be ambiguous).
  // Mirrors parseSlimDirective's tick-18 deny-list contract so an
  // operator who learned one route's projection rules knows the
  // other.
  const hasMinusPrefix = parts.some((p) => p.startsWith('-'));
  const allMinusPrefix = parts.every((p) => p.startsWith('-'));
  if (hasMinusPrefix && !allMinusPrefix) {
    return {
      kind: 'invalid',
      message:
        `?fields mixes deny-list (-<field>) and allowlist (<field>) entries; ` +
        `use one form or the other (got '${trimmed}')`,
    };
  }
  // Build a canonical-by-lower lookup so URL-case mangling still
  // resolves to the camelCase form the response body uses.
  const canonicalByLower = new Map<string, FilterReportField>();
  for (const f of FILTER_REPORT_FIELDS) canonicalByLower.set(f.toLowerCase(), f);
  if (allMinusPrefix) {
    // Deny-list arm: collect named fields (strip the prefix first),
    // then resolve the kept set as FILTER_REPORT_FIELDS minus those.
    const drop = new Set<FilterReportField>();
    for (const part of parts) {
      const after = part.slice(1).trim();
      if (after.length === 0) {
        return {
          kind: 'invalid',
          message:
            `?fields has a bare '-' (missing field name after the prefix); got '${trimmed}'`,
        };
      }
      const canonical = canonicalByLower.get(after.toLowerCase());
      if (!canonical) {
        return {
          kind: 'invalid',
          message: `?fields has unknown field '${after}'; valid: ${FILTER_REPORT_FIELDS.join(', ')}`,
        };
      }
      drop.add(canonical);
    }
    // Stable canonical-order kept set so the response echo is the
    // same shape regardless of input ordering.
    const fields = FILTER_REPORT_FIELDS.filter((f) => !drop.has(f));
    return { kind: 'ok', fields };
  }
  const resolved = new Set<FilterReportField>();
  for (const part of parts) {
    const canonical = canonicalByLower.get(part.toLowerCase());
    if (!canonical) {
      return {
        kind: 'invalid',
        message: `?fields has unknown field '${part}'; valid: ${FILTER_REPORT_FIELDS.join(', ')}`,
      };
    }
    resolved.add(canonical);
  }
  // Stable canonical ordering so the response echo doesn't depend
  // on input order. We sort by the FILTER_REPORT_FIELDS declaration
  // order (which matches the body field order) so the array reads
  // naturally for an operator skimming the JSON.
  const fields = FILTER_REPORT_FIELDS.filter((f) => resolved.has(f));
  return { kind: 'ok', fields };
}

/**
 * Tick 24: project a full filter-report body to ONLY the named
 * fields. Always preserves `reviewId` and `slim` (consumer-facing
 * identifiers that the route metadata depends on) regardless of the
 * allowlist -- the projection only governs data fields.
 *
 * Returns a fresh object; never mutates the input. The route adds
 * the `fields` echo on top of this projection so the caller can
 * audit what was actually returned.
 *
 * Pure: callers can rely on input immutability and deterministic
 * field ordering (matches `FILTER_REPORT_FIELDS` declaration order).
 */
export function projectFilterReportFields(
  body: Record<string, unknown>,
  fields: FilterReportField[],
): Record<string, unknown> {
  const allow = new Set<string>(fields);
  const out: Record<string, unknown> = {};
  // Always-preserved identifiers come first so dashboards binding to
  // `body.reviewId` keep working under projection.
  if ('reviewId' in body) out['reviewId'] = body['reviewId'];
  if ('slim' in body) out['slim'] = body['slim'];
  for (const field of FILTER_REPORT_FIELDS) {
    if (!allow.has(field)) continue;
    if (field in body) out[field] = body[field];
  }
  return out;
}
