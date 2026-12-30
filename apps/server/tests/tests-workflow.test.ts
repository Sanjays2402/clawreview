import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const testsPath = join(__dirname, '..', '..', '..', '.github', 'workflows', 'tests.yml');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
}
interface Workflow {
  name: string;
  jobs: Record<string, { steps: Step[] }>;
}

function loadTestsWorkflow(): Workflow {
  return parse(readFileSync(testsPath, 'utf8')) as Workflow;
}

describe('tests workflow', () => {
  const wf = loadTestsWorkflow();
  const step = wf.jobs.test?.steps ?? [];
  const runs = step.filter((s) => typeof s.run === 'string').map((s) => s.run as string);

  it('runs the workspace build so a broken build fails the tests gate', () => {
    // The build used to be switched off; a build error could land on main
    // while the tests workflow stayed green. Keep the build in this gate.
    expect(
      runs.some(
        (r) =>
          /\bpnpm exec turbo run build\b/.test(r) &&
          r.includes("--filter='!@clawreview/dashboard'"),
      ),
    ).toBe(true);
  });

  it('builds before running the tests', () => {
    const buildIdx = runs.findIndex((r) => /\bturbo run build\b/.test(r));
    const testIdx = runs.findIndex((r) => /\bturbo run test\b/.test(r));
    expect(buildIdx).toBeGreaterThanOrEqual(0);
    expect(testIdx).toBeGreaterThan(buildIdx);
  });
});
