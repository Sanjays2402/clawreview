import type { FastifyBaseLogger } from 'fastify';
import YAML from 'yaml';
import {
  AppAuth,
  COMMENT_MARKER,
  GitHubClient,
} from '@clawreview/github';
import { ProviderRegistry } from '@clawreview/llm';
import {
  aggregate,
  applyMinConfidence,
  applySeverityRules,
  applySuppressions,
  buildInlineComments,
  buildSuppressionMap,
  calibrateConfidence,
  computeDigestDrift,
  deriveCheckRun,
  findingDigest,
  findingDigestWithFilterReport,
  recomputeAggregateTotals,
  renderPrComment,
  similarityMerge,
} from '@clawreview/aggregator';
import { preflightBudget, runPipeline } from '@clawreview/agents';
import { ClawReviewConfigSchema, DEFAULT_CONFIG } from '@clawreview/types';
import { getMetrics, observeAgentExecutions, observeFindingsDropped, observeFindingsFilterPreApplied, observeReviewDigestPersistedDrift, observeSimilarityMerges, deriveReviewDigestPersistedDriftKind, deriveReviewDigestPersistedDriftLogLevel } from '@clawreview/telemetry';

import { env } from './env.js';
import { REVIEW_JOB, getQueue, type ReviewJobData } from './queue.js';
import { getReviewStore } from './services/review-store.js';
import { getRepoHealth } from './services/repo-health.js';
import { getNotifier } from './services/notifier.js';
import { getBudgetGuard } from './budget.js';

const BUDGET_BLOCKED_BODY = (limitUsd: number, spentUsd: number, periodKey: string) =>
  [
    '### ClawReview',
    '',
    `Skipping this review. The installation has reached its monthly LLM budget for ${periodKey} ` +
      `($${spentUsd.toFixed(2)} of $${limitUsd.toFixed(2)} spent).`,
    '',
    'Raise `budget.monthly_usd` in `.clawreview.yml`, or wait for the next billing month.',
  ].join('\n');

const PREFLIGHT_BLOCKED_BODY = (estimateUsd: number, spentUsd: number, limitUsd: number) =>
  [
    '### ClawReview',
    '',
    `Skipping this review. The estimated LLM cost for this PR ($${estimateUsd.toFixed(2)}) plus ` +
      `prior spend this month ($${spentUsd.toFixed(2)}) would exceed the monthly budget ` +
      `($${limitUsd.toFixed(2)}).`,
    '',
    'Options:',
    '- Split the PR into smaller changes so each one fits the remaining budget',
    '- Raise `budget.monthly_usd` in `.clawreview.yml`',
    '- Disable agents you do not need via `agents:` in `.clawreview.yml`',
  ].join('\n');

export async function startWorker(logger: FastifyBaseLogger): Promise<void> {
  const queue = getQueue();
  const providerRegistry = new ProviderRegistry({
    hermesBaseUrl: env.LLM_HERMES_BASE_URL,
    copilotBaseUrl: env.LLM_COPILOT_BASE_URL,
    copilotApiKey: env.LLM_COPILOT_API_KEY || undefined,
    openaiBaseUrl: env.LLM_OPENAI_BASE_URL,
    openaiApiKey: env.LLM_OPENAI_API_KEY || undefined,
  });

  await queue.process(REVIEW_JOB, async (raw) => {
    const data = raw as ReviewJobData;
    const log = logger.child({ job: REVIEW_JOB, owner: data.owner, repo: data.repo, pr: data.prNumber, reviewId: data.reviewId });
    log.info({ headSha: data.headSha, reason: data.reason }, 'review job started');
    const metrics = getMetrics({ service: 'clawreview-server' });
    const jobStart = process.hrtime.bigint();
    let recordedOutcome = false;
    const recordOutcome = (outcome: 'completed' | 'failed' | 'budget_exhausted' | 'skipped'): void => {
      if (recordedOutcome) return;
      recordedOutcome = true;
      const durationSeconds = Number(process.hrtime.bigint() - jobStart) / 1e9;
      metrics.reviewsCompletedTotal.inc({ outcome });
      metrics.reviewDurationSeconds.observe({ outcome }, durationSeconds);
    };
    const store = getReviewStore();
    try {
      await store.markRunning(data.reviewId);
    } catch (err) {
      log.warn({ err }, 'markRunning failed');
    }

    if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
      log.warn('GitHub App credentials missing, cannot post results');
      await store.fail(data.reviewId, new Error('GitHub App credentials not configured'));
      recordOutcome('failed');
      return;
    }

    let inProgressCheckRunId: number | undefined;
    let ghForCleanup: GitHubClient | undefined;
    try {

    const auth = new AppAuth({
      appId: env.GITHUB_APP_ID,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
    });
    const token = await auth.installationToken(data.installationId);
    const gh = new GitHubClient(token);
    ghForCleanup = gh;

    const cfgRaw = await gh.fetchRawFile({
      owner: data.owner,
      repo: data.repo,
      path: '.clawreview.yml',
      ref: data.headSha,
    });
    const cfg = parseConfig(cfgRaw, log);

    // Budget gate. Bail before spending any tokens if the installation is over
    // its monthly LLM budget; post a single comment so the PR author knows why.
    const budget = getBudgetGuard(env.DEFAULT_MONTHLY_BUDGET_USD);
    const limit = cfg.budget?.monthly_usd ?? env.DEFAULT_MONTHLY_BUDGET_USD;
    if (budget.wouldExceed(data.installationId, 0, limit)) {
      const snap = budget.snapshot(data.installationId, limit);
      log.warn({ snap }, 'installation over budget, skipping review');
      const skipBody = `${COMMENT_MARKER}\n${BUDGET_BLOCKED_BODY(snap.limitUsd, snap.spentUsd, snap.periodKey)}`;
      await gh.upsertReviewComment(
        { owner: data.owner, repo: data.repo, number: data.prNumber },
        { marker: COMMENT_MARKER, body: skipBody },
      );
      await store.fail(data.reviewId, new Error('budget_exhausted'));
      recordOutcome('budget_exhausted');
      return;
    }

    const diff = await gh.fetchPrDiff({ owner: data.owner, repo: data.repo, number: data.prNumber });

    // Cost pre-flight: estimate the LLM spend for this PR from the diff
    // shape + configured agents, and bail before any tokens are spent
    // when the estimate would push the installation past its monthly
    // budget. This catches cases the post-hoc `budget.wouldExceed(.., 0)`
    // check misses (an installation that is under budget but where a
    // very large PR would push it over in a single run).
    const preflightSpent = budget.snapshot(data.installationId, limit).spentUsd;
    const preflight = preflightBudget({
      diffText: diff,
      config: cfg,
      spentUsd: preflightSpent,
    });
    if (!preflight.ok) {
      log.warn(
        {
          estimateUsd: preflight.estimate.totalUsd,
          spentUsd: preflight.spentUsd,
          limitUsd: preflight.limitUsd,
          chunks: preflight.estimate.chunks,
        },
        'cost preflight blocked review',
      );
      const skipBody = `${COMMENT_MARKER}\n${PREFLIGHT_BLOCKED_BODY(
        preflight.estimate.totalUsd,
        preflight.spentUsd,
        preflight.limitUsd,
      )}`;
      await gh.upsertReviewComment(
        { owner: data.owner, repo: data.repo, number: data.prNumber },
        { marker: COMMENT_MARKER, body: skipBody },
      );
      await store.fail(data.reviewId, new Error('budget_preflight_blocked'));
      recordOutcome('budget_exhausted');
      return;
    }

    // Surface progress on the PR immediately so a long review run doesn't
    // look like silence. We create the check-run as `in_progress` here and
    // PATCH it to `completed` after aggregation. If creation fails (e.g.
    // missing checks: write permission on the App), we log and continue;
    // the final createCheckRun fallback below still runs.
    try {
      const startedCheck = await gh.createCheckRun(
        { owner: data.owner, repo: data.repo },
        {
          name: 'ClawReview',
          head_sha: data.headSha,
          status: 'in_progress',
          started_at: new Date().toISOString(),
          output: {
            title: 'ClawReview is analyzing this PR',
            summary:
              'Specialized agents are running over the diff. This check will update once review completes.',
          },
        },
      );
      inProgressCheckRunId = (startedCheck as { id?: number } | undefined)?.id;
    } catch (err) {
      log.warn({ err }, 'in_progress check-run creation failed, continuing');
    }

    const { summary, findings } = await runPipeline({
      diffText: diff,
      config: cfg,
      providerRegistry,
      concurrency: env.REVIEW_CONCURRENCY,
      pullRequest: {
        owner: data.owner,
        repo: data.repo,
        number: data.prNumber,
        headSha: data.headSha,
        baseSha: data.baseSha,
      },
    });

    const ruled = applySeverityRules(findings, cfg);
    if (ruled.applied.length > 0) {
      log.info(
        { rulesApplied: ruled.applied.length },
        'severity_rules_applied',
      );
    }
    if (ruled.dropped.length > 0) {
      // Surface the drop count separately so dashboards can show
      // "rule-dropped" findings as a distinct bucket from the
      // min_confidence floor and inline suppressions.
      log.info(
        { rulesDropped: ruled.dropped.length },
        'severity_rules_dropped',
      );
      observeFindingsDropped(metrics, 'severity_rule', ruled.dropped.length);
    }

    // Confidence calibration: floor low-confidence nits, promote
    // high-confidence security findings. Runs BEFORE aggregate so the
    // promoted severities compete on the maxPerFile cap.
    const calibrated = calibrateConfidence(ruled.findings);
    if (calibrated.applied.length > 0) {
      log.info(
        {
          calibrationApplied: calibrated.applied.length,
          rules: calibrated.applied.reduce<Record<string, number>>((acc, c) => {
            acc[c.rule] = (acc[c.rule] ?? 0) + 1;
            return acc;
          }, {}),
        },
        'confidence_calibration_applied',
      );
    }

    // Cross-agent similarity merge: collapse findings that two different
    // agents reported on the same line with overlapping rationale. The
    // CLI runs the same step so a local run and a server-driven run
    // produce identical aggregated output for the same diff.
    const sim = similarityMerge(calibrated.findings);
    if (sim.merged.length > 0) {
      log.info(
        {
          mergedCount: sim.merged.length,
          examples: sim.merged.slice(0, 5),
        },
        'similarity_merge_applied',
      );
      // Emit a Prometheus counter per (winner, loser) pair so dashboards
      // can graph which agent pairs duplicate most often -- those are the
      // best candidates for prompt consolidation.
      observeSimilarityMerges(metrics, sim.merged);
    }

    const aggregated = aggregate(sim.findings, {
      threshold: cfg.severity_threshold,
      maxPerFile: cfg.max_findings_per_file,
      minConfidence: cfg.min_confidence,
    });
    if (cfg.min_confidence > 0) {
      // Use the standalone helper so the dropped count comes from the
      // exact same filter `aggregate()` uses, AND we count drops only
      // once (no re-walking sim.findings inline). The helper clamps the
      // threshold; we treat any non-zero result as "floor is active".
      const floorCheck = applyMinConfidence(sim.findings, cfg.min_confidence);
      if (floorCheck.dropped.length > 0) {
        log.info(
          { droppedByFloor: floorCheck.dropped.length, minConfidence: floorCheck.threshold },
          'min_confidence floor applied',
        );
        observeFindingsDropped(metrics, 'min_confidence', floorCheck.dropped.length);
      }
    }

    // Honor inline `clawreview-ignore` / `clawreview-ignore-next-line`
    // markers in the diff. Suppressed findings are recorded for telemetry
    // but not posted.
    const suppressionMap = buildSuppressionMap(diff);
    const suppression = applySuppressions(aggregated.findings, suppressionMap);
    if (suppression.suppressed.length > 0) {
      log.info(
        { suppressed: suppression.suppressed.length, kept: suppression.kept.length },
        'inline suppression applied',
      );
      observeFindingsDropped(metrics, 'inline_suppression', suppression.suppressed.length);
    }
    aggregated.findings = suppression.kept;
    // Recompute totals and per-file groups from the surviving findings so
    // the rendered comment, the persisted summary, and `clawreview stats`
    // all agree on byte-identical counts. `recomputeAggregateTotals`
    // delegates the bucket arithmetic to `findingDigest()`, the same
    // helper the CLI's `stats` command consumes -- so the worker can
    // never drift from the CLI on the same findings array. A new bucket
    // added to `findingDigest` in a future tick automatically surfaces
    // here without a manual worker edit.
    recomputeAggregateTotals(aggregated);

    // Build the digest ONCE per review and hand the same reference to
    // BOTH the PR-comment renderer AND the review-store persistence so
    // dashboard + comment header + future drift detection all read
    // byte-identical numbers. The top-N caps mirror the CLI's `stats`
    // defaults (and the existing renderer call below) so an operator
    // running `clawreview stats` against the same findings array sees
    // the same ordering / truncation. Computed AFTER suppression so
    // `total` matches the visible findings count -- the digest counts
    // what was POSTED, not what was generated.
    //
    // Tick 13: also populate `hotspots` so the persisted digest carries
    // the same cluster list the PR-comment Hotspots block renders. The
    // dashboard `/api/reviews/:id` DTO surfaces digest.hotspots verbatim
    // so the detail page can render the same clusters without re-walking
    // findings. The CLI `clawreview stats` already knows how to consume
    // a digest with hotspots populated (no consumer changes needed).
    //
    // The comment renderer keeps computing its own hotspots block
    // (the inline `if (opts.hotspots)` path in renderPrComment) because
    // the block depends on cfg.hotspots (per-tenant opt-in), not on
    // whether the worker chose to populate the digest. Populating the
    // digest always is the right call for the dashboard: a tenant
    // that *disabled* the PR-comment hotspots block still benefits
    // from the dashboard surface, and the cost is one extra pass
    // over `findings` per review (a few microseconds even for the
    // largest reviews; aggregator/tests/digest.test.ts pins this).
    // Tick 20: pass the same `min_confidence` AND `severity_threshold`
    // filters the aggregator pipeline used into the digest. This keeps
    // the persisted digest in lock-step with what the PR comment header
    // ACTUALLY shows: aggregated.findings has already had the
    // min_confidence floor + severity threshold applied (by
    // `aggregate({ minConfidence, threshold })` and the standalone
    // `applyMinConfidence` pass above), so the digest filter is a
    // defence-in-depth no-op on the happy path. BUT it makes the
    // contract explicit: callers reading rec.digest from the review-
    // store know with certainty that no sub-threshold or low-confidence
    // findings leaked into the persisted counts -- the worker, the CLI,
    // the dashboard, and the comment header all share one filter
    // contract via findingDigest.
    //
    // The two filters compose: a tenant with cfg.min_confidence: 0.6
    // AND cfg.severity_threshold: 'medium' gets a digest that drops
    // every low-confidence finding AND every nit/low finding, matching
    // the aggregate() pipeline's surviving set exactly.
    //
    // Tick 22: switched from the bare findingDigest() call to
    // findingDigestWithFilterReport so the worker captures the
    // appliedFilters bits AND the input/dropped totals in a single
    // pass. The digest field of the wrapper is byte-identical to
    // what findingDigest() returns for the same inputs (a single
    // delegated call internally) so the rendered comment header and
    // the persisted digest are unchanged. The new metadata is
    // persisted on ReviewRecord.filterReport for the dashboard's
    // "did this review's snapshot get filtered?" banner; legacy
    // reviews keep the field absent.
    const reviewFilterReport = findingDigestWithFilterReport(aggregated.findings, {
      topCategories: 8,
      topAgents: 8,
      hotspots: true,
      minConfidence: cfg.min_confidence,
      severityThreshold: cfg.severity_threshold,
    });
    const reviewDigest = reviewFilterReport.digest;

    // Tick 22: worker-side filter-coverage telemetry. Fires twice
    // per completed review (once per phase) so an operator can chart
    // "writes that filter" alongside the tick-21 read-side counter.
    // Both phases see the SAME `applied` bit because cfg.min_confidence
    // and cfg.severity_threshold are the source of truth at BOTH
    // call sites (the aggregate() call at line 266 above + the
    // findingDigestWithFilterReport call here). The `.any` boolean
    // collapses both axes -- a future drill-down (which axis fired?)
    // reads ReviewRecord.filterReport.appliedFilters from the store.
    // The per-phase fire pattern lets a future refactor that decouples
    // the two filters surface where the divergence is without changing
    // the counter surface.
    const filterApplied = reviewFilterReport.appliedFilters.any;
    observeFindingsFilterPreApplied(metrics, 'aggregate', filterApplied);
    observeFindingsFilterPreApplied(metrics, 'worker_post', filterApplied);

    // Tick 15: WRITE-side persisted-drift counter. Compare the digest we
    // JUST built against the previously-persisted digest for this review
    // (if any). This pairs with the tick-13 read-side counter
    // (clawreview_review_digest_drift_total) so an operator gets a
    // complete observability picture:
    //
    //   - read-side fires when a dashboard /digest call sees a stale
    //     persisted snapshot (was the cached number wrong?).
    //   - write-side fires when a re-run produces different counts than
    //     the prior run (did re-running actually change anything?).
    //
    // Three kinds (vs the read-side's two) because the worker has the
    // "no prior digest existed" case: a first-time run for this review
    // OR a legacy review created before tick 12 persisted digests at
    // all. Counting first runs as `fresh` (rather than `stale`) keeps
    // the dashboard's "stale rate" from spiking on cold starts.
    //
    // The store.get() call here is cheap (in-memory map lookup on the
    // current InMemoryReviewStore) and the metric fire is a single
    // counter increment. We intentionally derive the drift even when
    // priorDigest is null so the closed-set predicate
    // (`deriveReviewDigestPersistedDriftKind`) gets a real `drift`
    // shape -- otherwise we'd have to special-case the kind logic
    // inside the worker.
    const priorRec = await store.get(data.reviewId);
    const priorDigest = priorRec?.digest ?? null;
    const priorDriftBaseline = priorDigest ?? findingDigest([], { hotspots: false });
    const persistedDrift = computeDigestDrift(priorDriftBaseline, reviewDigest);
    observeReviewDigestPersistedDrift(metrics, priorDigest, persistedDrift);
    // Tick 16: pick the structured log level via the pure
    // `deriveReviewDigestPersistedDriftLogLevel` predicate instead of
    // hard-coding `log.info`. The `stale` kind now elevates to `warn`
    // so an on-call's existing log-level alerts (e.g. a CloudWatch
    // filter on `level >= 40`) picks up the event without needing the
    // Prometheus pipeline. `unchanged` stays at `info` (useful for
    // completion audits but not alert-worthy), and `fresh` emits no
    // log line at all (first-run / legacy review: the counter already
    // captures the volume; logging here would flood with no signal).
    const persistedKind = deriveReviewDigestPersistedDriftKind(priorDigest, persistedDrift);
    const logLevel = deriveReviewDigestPersistedDriftLogLevel(persistedKind);
    if (logLevel !== 'none') {
      const fields = {
        kind: persistedKind,
        totalDelta: persistedDrift.totalDelta,
        severityDelta: persistedDrift.bySeverityDelta,
        hasDrift: persistedDrift.hasDrift,
      };
      const message = persistedKind === 'stale'
        ? 'review digest changed between runs'
        : 'review digest unchanged between runs';
      if (logLevel === 'warn') {
        log.warn(fields, message);
      } else {
        log.info(fields, message);
      }
    }

    const body = `${COMMENT_MARKER}\n${renderPrComment(aggregated, {
      prNumber: data.prNumber,
      headSha: data.headSha,
      dashboardUrl: `${env.DASHBOARD_URL}/r/${encodeURIComponent(`${data.owner}/${data.repo}`)}/${data.prNumber}`,
      // Top-N caps mirror the CLI's `stats` defaults so an operator
      // running `clawreview stats --by category` against the same
      // findings array sees byte-identical ordering / truncation.
      // The renderer consumes the pre-built digest so it never walks
      // the findings array a second time -- same numbers the
      // dashboard and CLI use.
      topCategories: 8,
      topAgents: 8,
      // Tick 16: render the "By tag" breakdown line so the PR comment
      // header carries the same per-tag ordering the dashboard reads
      // from digest.topTags. Cap 8 mirrors the agent / category caps;
      // when a repo doesn't tag its findings the line silently
      // collapses to a single `(untagged) N` entry (or no line at
      // all when total = 0 -- the no-findings path skips this branch).
      topTags: 8,
      digest: reviewDigest,
    })}`;

    const commentResult = await gh.upsertReviewComment(
      { owner: data.owner, repo: data.repo, number: data.prNumber },
      { marker: COMMENT_MARKER, body },
    );

    // Optional: post inline review comments anchored on patched lines.
    if (cfg.inline_comments?.enabled) {
      try {
        const { anchored } = buildInlineComments(aggregated.findings, diff, {
          minSeverity: cfg.inline_comments.min_severity,
          max: cfg.inline_comments.max,
        });
        if (anchored.length > 0) {
          const review = await gh.createReview(
            { owner: data.owner, repo: data.repo, number: data.prNumber },
            {
              commitSha: data.headSha,
              body: `ClawReview posted ${anchored.length} inline ${anchored.length === 1 ? 'comment' : 'comments'}.`,
              comments: anchored,
            },
          );
          log.info({ reviewId: review.id, inlineCount: review.submittedInlineCount }, 'inline review posted');
        }
      } catch (err) {
        log.warn({ err }, 'inline review failed, continuing with summary comment only');
      }
    }

    const check = deriveCheckRun(aggregated, data.headSha);
    let checkRun: { id: number } | undefined;
    if (inProgressCheckRunId) {
      // Promote the existing in_progress run to completed so PR authors
      // see a single check entry transition, not two separate ones.
      try {
        checkRun = await gh.updateCheckRun(
          { owner: data.owner, repo: data.repo, checkRunId: inProgressCheckRunId },
          {
            ...check,
            status: 'completed',
            completed_at: new Date().toISOString(),
          },
        );
      } catch (err) {
        log.warn({ err, checkRunId: inProgressCheckRunId }, 'check-run update failed, recreating');
      }
    }
    if (!checkRun) {
      checkRun = await gh.createCheckRun(
        { owner: data.owner, repo: data.repo },
        {
          ...check,
          head_sha: data.headSha,
        },
      );
    }

    const completedRec = await store.complete(data.reviewId, summary, aggregated.findings, {
      commentId: (commentResult as { id?: number } | undefined)?.id,
      checkRunId: (checkRun as { id?: number } | undefined)?.id,
      // Persist the worker-built digest verbatim so the dashboard
      // /api/reviews/:id DTO surfaces byte-identical numbers without
      // re-walking the findings array.
      digest: reviewDigest,
      // Tick 22: also persist the filter report (sans embedded
      // digest -- the digest is on rec.digest, redundant copy would
      // balloon the persisted shape and let the two views drift).
      // Surfaces appliedFilters + inputTotal + droppedTotal on
      // ReviewRecord.filterReport so /api/reviews/:id can render
      // "this review's snapshot dropped N of M findings via
      // min_confidence >= 0.6" without recomputing.
      filterReport: {
        inputTotal: reviewFilterReport.inputTotal,
        droppedTotal: reviewFilterReport.droppedTotal,
        appliedFilters: reviewFilterReport.appliedFilters,
      },
    });
    getRepoHealth().recordSuccess(data.owner, data.repo);

    // Fire-and-forget outbound notification. Failures here must never
    // break the review pipeline.
    void getNotifier()
      .notify(completedRec)
      .then((r) => {
        if (r.delivered) log.info({ status: r.status }, 'notifier_delivered');
        else if (r.skipped) log.debug({ skipped: r.skipped }, 'notifier_skipped');
        else log.warn({ err: r.error, status: r.status }, 'notifier_failed');
      })
      .catch((e) => log.warn({ err: e }, 'notifier_threw'));

    // Record cost after the run completes so the next job sees the new total.
    budget.spent(data.installationId, summary.totalCostUsd, limit);

    // Domain metrics: cost spent, findings posted, and completion outcome.
    if (summary.totalCostUsd > 0) {
      metrics.llmCostUsdTotal.inc({ outcome: 'completed' }, summary.totalCostUsd);
    }
    for (const f of aggregated.findings) {
      metrics.reviewFindingsTotal.inc({ severity: f.severity });
    }
    // Per-agent latency / outcome / findings counts derived from the
    // pipeline summary. Gives operators the same per-agent visibility
    // the dashboard already has, scoped to Prometheus.
    observeAgentExecutions(metrics, summary.agentExecutions);
    recordOutcome('completed');

    log.info(
      {
        findings: aggregated.findings.length,
        agents: summary.agentExecutions.map((a) => ({ name: a.agent, status: a.status, ms: a.durationMs })),
      },
      'review job completed',
    );
    } catch (err) {
      log.error({ err }, 'review job failed');
      // If we already posted an in_progress check-run, flip it to failure
      // so the PR doesn't show a stuck running check after a crash.
      if (ghForCleanup && inProgressCheckRunId) {
        try {
          await ghForCleanup.updateCheckRun(
            { owner: data.owner, repo: data.repo, checkRunId: inProgressCheckRunId },
            {
              status: 'completed',
              conclusion: 'failure',
              completed_at: new Date().toISOString(),
              output: {
                title: 'ClawReview failed',
                summary:
                  'The review pipeline raised an error before findings could be posted. Check the worker logs or rerun from the dashboard.',
              },
            },
          );
        } catch (cleanupErr) {
          log.warn({ err: cleanupErr }, 'failed to mark check-run as failure on cleanup');
        }
      }
      await store.fail(data.reviewId, err as Error);
      getRepoHealth().recordFailure(data.owner, data.repo, (err as Error).message);
      // Notify on failure if configured. Best-effort.
      try {
        const failedRec = await store.get(data.reviewId);
        if (failedRec) {
          void getNotifier()
            .notify(failedRec)
            .catch((e) => log.warn({ err: e }, 'notifier_threw_on_failure'));
        }
      } catch (e) {
        log.warn({ err: e }, 'notifier_lookup_failed');
      }
      recordOutcome('failed');
      throw err;
    }
  });
}

function parseConfig(raw: string | null, log: FastifyBaseLogger) {
  if (!raw) return DEFAULT_CONFIG;
  try {
    const parsed = YAML.parse(raw);
    return ClawReviewConfigSchema.parse(parsed);
  } catch (err) {
    log.warn({ err }, 'invalid .clawreview.yml, falling back to defaults');
    return DEFAULT_CONFIG;
  }
}
