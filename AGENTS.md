# Agent Guidance

Guidance for coding agents working in this repository, including the automated Codex review that runs on every non-draft pull request. The contribution workflow is in [CONTRIBUTING.md](CONTRIBUTING.md).

## Code Review Rules

### Severity

- P1 requires both a reachable path under normal operation and a material runtime consequence: user-visible breakage, data loss, data exposed across owners, an authentication or access-control bypass, a storage migration that fails on an existing database, a published package that ships broken, or a leaked secret.
- Do not report extreme-scale assumptions or narrow race windows whose worst case is minor or cleared by a reload (at most low-priority, never P1).
- Inaccuracies that only affect documentation, comments, skill text or the PR description are at most P2. Do not report wording that cannot cause a failure or a wrong action.
- Do not report pure style, naming or readability preferences.

### Context and scope

- Read the PR description before reviewing. Do not raise an issue the description already accounts for (handled in another PR or issue, or a deliberate trade-off with its reason) unless you can show that explanation is wrong.
- Before reporting, verify the mount point, guards, effective configuration, and protocol signals in the current commit. Do not report paths that are unreachable under the current code or unobservable in the protocol.
- When the PR description documents a best-effort heuristic, known limitation, or deliberate removal, do not file repeated edge cases of the same class or ask to add back removed UI.
- Do not raise again an issue whose thread already has a reply explaining why it stays.
- When reviewing new commits, report only problems introduced or exposed by the new or changed code. Do not add edge cases on code the push did not touch.
- Do not report pre-existing behavior that the PR does not change.
- When successive findings share one design cause, raise the root cause once and consider narrowing scope or simplifying the approach instead of patching each edge case.
- When a fix needs changes outside the PR (callers, documentation, other packages), name the file paths.

### Focus areas

- Owner scoping: reads and writes of courses, sessions, materials and settings stay within the requesting owner.
- Storage schema changes (`packages/@openmaic/storage`): compatible with databases that are already deployed.
- Published packages (`packages/@openmaic/*`): a change to published behavior comes with the version bump described in [Changing a Published Package](CONTRIBUTING.md#changing-a-published-package).
- Provider neutrality: shared layers do not hard-code a specific model or service vendor; vendor-specific behavior stays in that provider's module.
- Prompt and schema first: fix generation or model behavior at the prompt or schema boundary instead of heuristic output patching or rigid code gates; validate deterministic prerequisites upfront rather than building complex mid-run recovery.
- Runtime and prompt hygiene: delimit authoritative runtime state from learner input, keep feature-specific rules out of global prompts, and keep docs or UI copy aligned when scope changes.
- Server-side requests to user-supplied URLs go through the existing URL guard.
- User-facing errors: the UI chooses a translated sentence by error code (`lib/i18n/error-text.ts`) and falls back to the surface's own generic sentence. A server, provider or exception message is never the sentence; show it only under technical details, next to a settings test, or in the CLI.

## Windows

New features must work on Windows as well as on macOS and Linux. For a change that touches processes, signals, paths or file permissions, say in the PR description how you checked it on Windows. What usually differs:

- `child.kill()` ends a process at once, without its shutdown. Ctrl-C reaches every process of the console by itself.
- Paths contain `\` and drive letters, and often spaces or non-ASCII characters.

CI checks a pull request on Windows with one job: install, types, and the CLI and the Runtime as real processes. Add a test there when it does not reach your change. The unit tests run on Windows in the merge queue and after a push to `main`. Ask a maintainer for the `windows` label when your change touches one of the areas above or adds unit tests for them: it runs the unit tests on the pull request at once, and again with every push.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
