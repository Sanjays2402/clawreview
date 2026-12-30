import { z } from 'zod';

import { SeveritySchema } from './severity.js';

export const AgentNameSchema = z.enum([
  'security',
  'performance',
  'style',
  'accessibility',
  'sql-injection',
  'secrets',
]);
export type AgentName = z.infer<typeof AgentNameSchema>;

export const ClawReviewConfigSchema = z.object({
  agents: z.array(AgentNameSchema).default(['security', 'performance', 'style', 'secrets']),
  severity_threshold: SeveritySchema.default('low'),
  /**
   * Floor on a finding's `confidence`. Findings strictly below this
   * value are dropped during aggregation, regardless of severity.
   * Independent of severity calibration (which only NUDGES severity).
   * Range [0, 1]; default 0 (no floor).
   */
  min_confidence: z.number().min(0).max(1).default(0),
  ignore: z.array(z.string()).default([]),
  models: z.partialRecord(AgentNameSchema, z.string()).default({}),
  budget: z
    .object({
      monthly_usd: z.number().positive().default(50),
    })
    .default({ monthly_usd: 50 }),
  custom_rules: z.array(z.string()).default([]),
  max_findings_per_file: z.number().int().positive().default(8),
  comment_style: z.enum(['compact', 'detailed']).default('detailed'),
  inline_comments: z
    .object({
      enabled: z.boolean().default(false),
      min_severity: SeveritySchema.default('medium'),
      max: z.number().int().positive().default(20),
    })
    .default({ enabled: false, min_severity: 'medium', max: 20 }),
  review_limits: z
    .object({
      max_changed_lines_per_file: z.number().int().positive().default(1500),
      max_patch_bytes_per_file: z.number().int().positive().default(256 * 1024),
      include_generated: z.boolean().default(false),
    })
    .default({
      max_changed_lines_per_file: 1500,
      max_patch_bytes_per_file: 256 * 1024,
      include_generated: false,
    }),
  severity_rules: z
    .array(
      z.object({
        /** Glob pattern matched against the finding's file path. */
        path: z.string().min(1),
        /** Optional category filter; if absent, matches all categories. */
        category: z.string().min(1).optional(),
        /** Optional agent filter. */
        agent: z.string().min(1).optional(),
        /**
         * Optional inclusive lower bound on the finding's `confidence`.
         * Composes with the matchers above so an operator can write
         * "drop low-confidence style nits": `{ category: 'style',
         * max_confidence: 0.4, drop: true }`. Range [0, 1].
         */
        min_confidence: z.number().min(0).max(1).optional(),
        /**
         * Optional inclusive upper bound on the finding's `confidence`.
         * Same composition as `min_confidence` -- a rule with both set
         * only matches findings whose confidence falls in the band.
         */
        max_confidence: z.number().min(0).max(1).optional(),
        /** Either an absolute severity to set, or a +/- step relative to current. */
        set: SeveritySchema.optional(),
        bump: z.number().int().min(-4).max(4).optional(),
        /**
         * Drop the finding entirely instead of rewriting its severity.
         * Useful for "anything below 0.3 confidence in vendor/** is
         * noise" rules. The dropped finding is still recorded in the
         * audit trail (`ApplyRulesResult.dropped`) so dashboards can
         * show it as a separate bucket from `min_confidence` drops.
         */
        drop: z.boolean().optional(),
        /** Human-readable note appended to the finding's tags for audit. */
        reason: z.string().min(1).max(120).optional(),
      })
        .refine(
          (r) => r.set !== undefined || r.bump !== undefined || r.drop === true,
          { message: 'severity_rules entry must specify set, bump, or drop' },
        )
        .refine(
          (r) =>
            r.min_confidence === undefined ||
            r.max_confidence === undefined ||
            r.min_confidence <= r.max_confidence,
          { message: 'severity_rules min_confidence must be <= max_confidence' },
        ),
    )
    .default([]),
});
export type ClawReviewConfig = z.infer<typeof ClawReviewConfigSchema>;

export const DEFAULT_CONFIG: ClawReviewConfig = ClawReviewConfigSchema.parse({});
