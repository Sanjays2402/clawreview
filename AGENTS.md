# AGENTS.md

Instructions for AI coding agents, and a quick start for people.

Reviews GitHub pull requests with several AI agents and combines their findings. A pnpm monorepo in TypeScript. [CONTRIBUTING.md](CONTRIBUTING.md) applies too.

## Set up and check

You need Node 20 or newer and pnpm 10.

```bash
pnpm install
pnpm exec turbo run test --only
```

To test one package only:

```bash
cd packages/diff
pnpm exec vitest run
```

The tests need no database, no Redis and no model. `docs/agents.md` is about something else: the reviewers inside this project.

## Where things are

- `packages/diff`: reads diffs and picks the files to review
- `packages/agents`, `packages/llm`: the reviewers and the calls to models
- `packages/aggregator`: removes duplicates, compares runs and writes reports
- `packages/queue`: background jobs, in memory or with BullMQ
- `packages/github`: the GitHub API and webhook signatures
- `apps/server`, `apps/dashboard`, `apps/cli`: the server, the web page and the command line

## Rules for this project

- A webhook must never be lost, and the same one must never cause two reviews.
- The in-memory queue must behave like BullMQ, because tests and small setups rely on it.
- Diffs, comments and model answers are untrusted. They must not be able to change what the reviewer is allowed to do.
- Never log tokens or the source code of private repositories.
- Every call to a model costs money. Respect the budget, and don't retry without a limit.

## Pull requests

- Fix one issue per pull request, and keep the change small.
- Start with a test that fails, then fix the code. The test should pass afterwards.
- Run the checks above and say in the pull request what you ran and what happened. If something fails, say so.
- Link the issue, for example `Fixes #1`, and explain in plain words what was wrong and why the change fixes it.
- Don't reformat code you didn't change, add dependencies without a reason, or weaken a test to make it pass.
- Never commit keys, tokens or personal data. Use made-up values in tests.

Good places to start: [issues labelled `agent-friendly`](https://github.com/Sanjays2402/clawreview/issues?q=is%3Aissue+is%3Aopen+label%3Aagent-friendly). Each one says when the work counts as done.
