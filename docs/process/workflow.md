# Development workflow

How a change travels from idea to a released version. The rules it enforces live in [CLAUDE.md](../../CLAUDE.md),
[code-quality.md](../code-quality.md) and [code-style.md](../code-style.md); this document is only the sequence and
who does each step.

## Roles

| Role | Who | Does |
|---|---|---|
| Planner and reviewer | Opus | Designs the change, writes the implementer's prompt, runs the deep review. |
| Implementer | Sonnet | Builds from the prompt, runs the gate, fixes review findings. Never tags, releases or approves. |
| Verifier agents | `.claude/agents/` | Read-only reviewers that report `file:line — issue — fix`; they never fix. |
| Copilot | GitHub | Reviews the PR automatically; its comments are triaged, not obeyed. |
| Maintainer | A person | Opens PRs, merges, cuts releases, approves the staged npm version. |

The verifier agents, run through [`/engine-review`](../../.claude/skills/engine-review/SKILL.md):

| Agent | Model | Checks |
|---|---|---|
| `engine-api-reviewer` | inherit | Public API and semver, driver-free and consumer-free, no error taxonomy. |
| `engine-quality-reviewer` | sonnet | Non-negotiables 4–8 and 11–12, the two quality documents. |
| `engine-test-reviewer` | sonnet | Generic tests for every behavior change, regression proof, fake timers, type tests. |
| `engine-docs-reviewer` | sonnet | `architecture.md`, ADRs, README examples, `CLAUDE.md` and Copilot mirror. |
| `engine-review-triage` | inherit | Classifies PR review comments and drafts the thread replies. |

## The loop

1. **Design or ADR.** A structural or contract change is designed first; a new decision gets an ADR in `docs/adr/`.
2. **Prompt.** The planner writes a self-contained prompt for the implementer: scope, files, tests, the gate.
3. **Build.** The implementer works on a branch off the latest `main` and runs the gate
   (`npm run lint && npm run typecheck && npm run test && npm run build && npm run check:consumer`).
4. **`/engine-review`.** Required for a feature-sized change (a `src/index.ts` export added or changed, a change to
   engine semantics, an ADR added or revised, or about five or more files). It returns one review and one fix prompt.
5. **Deep review.** The planner reads the design, the prompt and the diff, with `engine-api-reviewer` as a second
   check on feature-sized branches.
6. **Fix rounds.** The implementer fixes what the reviews found, re-runs the gate and `/engine-review`, and repeats
   until nothing blocking remains.
7. **PR.** The implementer pushes the branch and the maintainer opens the PR against `main`; CI must pass. The
   description states the self-review result and ends with the deviations and known limits.
8. **Triage.** `engine-review-triage` classifies every review comment as valid, already covered or out of scope. Only
   valid ones are fixed; every thread gets a reply naming the SHA.
9. **Squash merge.** The title's type says what ships: `feat` is a minor, `fix` a patch, `!` or a `BREAKING CHANGE:`
   footer a major. `docs`, `test`, `refactor`, `chore` and `ci` ship nothing on their own.
10. **Release.** A separate `chore: release X.Y.Z` PR bumps `package.json` and `package-lock.json`. After it merges,
    the maintainer publishes a GitHub Release tagged `vX.Y.Z`, matching `package.json`.
    `.github/workflows/release.yml` runs the gate and stages the version on npm; the version goes live only once the
    maintainer approves it on npmjs.com (or with `npm stage approve <id>`).
11. **Consumer.** The consumer bumps its dependency on the released version.

An implementer never bumps a version outside the release PR, and never tags, releases or approves.

## When a consumer needs a change

The change is made and released here, then the consumer bumps the dependency. The engine is never forked or patched
inside a consumer, and a consumer-specific concept never enters this repository: it belongs in the consumer's adapter.

## When to stop

- **Stop reviewing** when a round returns no blocking finding and the remaining should-change items were each
  weighed and either fixed or answered. A reviewer that only restates a settled point is a signal to stop.
- **Stop fixing and go back to design** when a fix needs a contract change the design did not name, or when two fix
  rounds in a row bring new blocking findings: the design, not the code, is the problem.
- **Stop and ask the maintainer** for a breaking change, a new runtime dependency, a loosened lint rule, or a
  decision that would contradict an accepted ADR.
- **Do not loop on taste.** A style disagreement is settled by `code-quality.md` or `code-style.md`; if they are
  silent, the author's choice stands.
