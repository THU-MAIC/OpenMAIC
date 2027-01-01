# Contributing to OpenMAIC

Thank you for your interest in contributing to OpenMAIC! This guide will help you get started and ensure a smooth collaboration.

## How to Contribute

| Contribution type | What to do |
| --- | --- |
| **Bug report** | Open an issue with the [Bug Report](https://github.com/THU-MAIC/OpenMAIC/issues/new?template=bug_report.yml) template |
| **Bug fix or small change** | Open a PR directly (link the issue if one exists) |
| **Extending existing features** (e.g. adding a new model provider, new TTS engine) | Open a PR directly; see [Provider and Vendor Integrations](#provider-and-vendor-integrations) |
| **New feature or architecture change** | Needs an accepted issue or a [Discussion](https://github.com/THU-MAIC/OpenMAIC/discussions/categories/ideas) **before** opening a PR |
| **Feature idea** | Start a thread in [Discussions → Ideas](https://github.com/THU-MAIC/OpenMAIC/discussions/new?category=ideas) |
| **Design / UI change** | Discuss in a GitHub Discussion first — include mockups or screenshots |
| **Refactor-only PR** | Not accepted unless a maintainer explicitly requests it |
| **Documentation** | Open a PR directly |
| **Question** | Ask in [Discussions → Q&A](https://github.com/THU-MAIC/OpenMAIC/discussions/new?category=q-a) so the answer stays searchable; [Discord](https://discord.gg/p8Pf2r3SaG) is there for chat |

Issues are for bugs. Feature ideas and questions go to Discussions; an idea that maintainers accept becomes an issue.

## Issue Lifecycle

Every open issue is untriaged until a maintainer looks at it, then gets one of these outcomes:

| You see | It means |
| --- | --- |
| An assignee | Accepted, and someone is working on it or plans to |
| `help wanted` | Accepted and open to outside contributors: comment to claim it |
| `status:needs-info` | A maintainer asked a question. Replying removes the label; with no reply from the reporter within **14 days**, the issue is closed as not planned and can be reopened once the information is added |
| `status:blocked` | Waiting on maintainers, usually a design decision or an RFC |
| Closed as duplicate or not planned | Not an issue to work on here; ideas move to Discussions → Ideas, questions to Discussions → Q&A |

An issue with an open linked PR counts as in progress. An assigned issue with no activity for 14 days gets a reminder (and may be closed 7 days later if still inactive, subject to the exemptions in [MAINTAINING.md](MAINTAINING.md)), and a `help wanted` issue with no activity for 90 days is closed. Maintainers describe the full process in [MAINTAINING.md](MAINTAINING.md).

## Claiming Issues

To avoid duplicate effort, please **comment on an issue** to claim it before you start working. A maintainer will assign you.

- If **no PR or meaningful update** (WIP commit, progress comment) appears within **7 days**, the issue may be reassigned to someone else.
- If you see an issue already assigned, reach out to the assignee first to coordinate — you may be able to collaborate or split the work.
- If you can no longer work on a claimed issue, please leave a comment so others can pick it up.

## Prerequisites

- [Node.js](https://nodejs.org/) >= 24
- [pnpm](https://pnpm.io/) (latest)
- On Alpine Linux and Windows on ARM: [Docker](https://docs.docker.com/get-docker/) for a local PostgreSQL database (`pnpm db:up`), or any PostgreSQL 16 you can point `DATABASE_URL` at. On macOS, other Linux systems and Windows (x64) `pnpm install` brings a database
- A copy of `.env.local` — see [`.env.example`](.env.example) for reference

## Getting Started

```bash
# Clone the repository
git clone https://github.com/THU-MAIC/OpenMAIC.git
cd OpenMAIC

# Install dependencies
pnpm install

# Set up environment variables
cp .env.example .env.local
# Edit .env.local with your API keys

# Start the development server. Without DATABASE_URL it uses a database of its own
# for this checkout, and prints where that is.
pnpm dev
```

The E2E suite (`pnpm test:e2e`) needs a `DATABASE_URL`. `pnpm db:up` starts a
separate PostgreSQL in Docker on `127.0.0.1:5432`, shared by every checkout on this
machine (set `OPENMAIC_DB_PORT` for another port). Uncomment the local
`DATABASE_URL` line in `.env.local` and use the same port. `pnpm db:down` stops it
and keeps its data.

`pnpm install` and `pnpm dev` also build the standalone HTML player (`lib/standalone-player`,
used by "Export as HTML") once. It is not rebuilt on change: after
editing the player, run `pnpm build:standalone-player` before exporting again.

`pnpm dev` starts the Runtime next to the dev server. The pages and routes of the web
server reload after an edit; the Runtime (`runtime/`, and what it runs of `lib/`: the
background workers, course generation and the agent) keeps the code it started with.
Restart `pnpm dev` after editing that: it builds the Runtime again when its sources
changed, as `pnpm runtime` and `pnpm openmaic serve` do.

## Development Workflow

1. **Fork** the repository and create a branch from `main`:
   ```bash
   git checkout -b feat/your-feature main
   ```
2. **Branch naming convention:**
   - `feat/` — new features or enhancements
   - `fix/` — bug fixes
   - `docs/` — documentation changes
3. Make your changes and **test locally**.
4. Run **all CI checks** before committing (see below).
5. Open a **Pull Request** against `main`.

### Environment Variable Changes

When adding or renaming an operator-facing environment variable, update
[`.env.example`](.env.example) in the same PR. Document whether it is optional,
its safe default or example value, and whether it is read at build time or
runtime. Variables used only by tests, CI, or internal development scripts do
not need to be added to the template, but their owning file or documentation
must make that limited scope clear.

## Before You Submit a PR

Run the following checks locally — CI will run them too, but catching issues early saves everyone time:

```bash
# 1. Format code
pnpm format

# 2. Lint (with auto-fix)
pnpm lint --fix

# 3. TypeScript type checking
npx tsc --noEmit
```

If formatting or lint auto-fixes produce changes, include them in your commit.

### Local Testing

Before marking a PR as **Ready for Review**, you **must**:

1. **Verify your goal** — confirm that the PR achieves what it set out to do (bug is fixed, feature works as expected, etc.)
2. **Regression test** — manually check that existing functionality is not broken by your changes (e.g. navigate key flows, verify related features still work)
3. **Run CI checks locally** (see above)
4. **Verify behavior changes against a real model or running app** — for prompt, orchestration, or large feature changes, unit or mocked tests alone are not enough; attach evidence from the running app or real model (with a comparable baseline when claiming a generation improvement)

If you have not completed local verification, keep your PR in **Draft** status. Only move it to Ready for Review once you are confident it works and does not regress other features.

### PR Guidelines

- **Link the issue if one exists** — use `Closes #123` or `Fixes #456` in the PR description. Bug fixes and small changes do not need an issue first; new features and architecture changes need an accepted issue or a Discussion.
- **Keep PRs focused** — one concern per PR; do not mix unrelated changes
- **Describe what and why** — fill out the [PR template](.github/pull_request_template.md)
- **Attach complete visual evidence** — for UI changes, attach before/after screenshots of the full page or with surrounding layout context (not isolated crops), covering affected states, themes, and viewports, plus short recordings for interaction changes. Upload media in the PR description rather than committing review images to the repo, and note real-device checks for mobile changes
- **Ensure CI passes** before requesting review
- **All UI text must be internationalized (i18n)** — do not hardcode user-facing strings

### Review Threads

Every non-draft PR gets an automated Codex review on each push; a draft is not reviewed until it is marked ready. The review follows the rules in [AGENTS.md](AGENTS.md). Its findings are advisory, and a maintainer makes the final review and merge decision.

`main` only accepts a PR once every review thread is resolved, so handling the threads is part of getting a PR merged:

- **PR authors resolve addressed threads.** After fixing a finding or explaining why it stays, the PR author clicks Resolve; do not leave addressed threads open waiting for a maintainer, and do not request maintainer review while Codex threads remain unresolved.
- **Answer every thread before resolving it.** Either fix the finding and reply with the commit, or reply with why it stays (tracked in another issue or PR, or a deliberate trade-off). Do not resolve a thread silently.
- **Outdated threads too.** When a later change removes or rewrites the code a thread points at, reply briefly to say so and resolve it.
- **Keep the PR in draft while it is still changing.** Every push to a ready PR triggers a new review and dismisses earlier approvals; mark it ready once the changes are in.
- **A stuck review does not block.** If the Codex review fails, or keeps running for about 20 minutes on the same commit, the maintainer decides from CI and their own review.

## Commit Message Convention

We follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <short description>

[optional body]

[optional footer]
```

**Types:** `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `perf`, `style`

Examples:

```
feat(tts): add Azure TTS provider
fix(whiteboard): prevent canvas from resetting on window resize
docs: add CONTRIBUTING.md
```

## Changing a Published Package

The `@openmaic` packages listed in [`scripts/openmaic-packages.mjs`](scripts/openmaic-packages.mjs) are published to npm. Anything that ships inside one of those tarballs is under version control in the literal sense — the version number on npm has to keep meaning "this exact source".

**If your PR changes a publishable file in one of those packages, bump that package's `version` in its `package.json` in the same PR.** CI enforces this, and without the bump you will see:

```
<package>: publishable package inputs changed but version did not increase
```

What counts as publishable: everything under the package directory except files that never reach the tarball, such as `docs/`, `test/`, and `vitest.config.ts`. Editing only those needs no bump. The exact set lives in `scripts/check-package-version-bumps.mjs`.

Choosing the number is a [semver](https://semver.org/) judgement, and it is yours to make rather than something CI can infer:

- **patch** — a fix that changes no documented behaviour
- **minor** — new behaviour that existing consumers can ignore
- **major** — anything an existing consumer must react to

For packages below `1.0.0`, a **minor** bump signals a breaking change and a **patch** bump signals a compatible change, following common 0.x semver practice; the **major** rule applies from `1.0.0`.

Be deliberate with `@openmaic/dsl`. It is the contract the other packages and downstream deployments validate against, so a change that narrows what an existing document may contain is a breaking change even when the diff looks small.

You never publish anything yourself. Once your PR is merged, a version that is not yet on the registry is released automatically, and a `@openmaic/<name>@<version>` tag is written afterwards to record it. That tag is a marker, not a trigger: pushing one does not release anything.

## App Releases

App versions (the `vX.Y.Z` tags and GitHub Releases) say what a release is about. They are separate from the npm package rules above.

- **Minor (`x.Y.0`)** — a themed release, titled by its theme (1.0.0 *Build courses with an agent*, 1.1.0 *Classroom chat on an agent loop*, 1.2.0 *Server-first*). Large migrations go through `-rc.N` pre-releases first.
- **Patch (`x.y.Z`)** — cut from `main` with whatever has merged since the last release: fixes, security, and features alike, typically every one to three weeks. A patch may carry a breaking change when one is needed (tightening a default, retiring a superseded path); it is listed first under **Breaking Changes** with upgrade steps.
- While `main` is in a minor's release-candidate cycle, security fixes for the current line ship as patches from a `release/x.y.x` branch.

Every release has a `CHANGELOG.md` section, and the GitHub Release title names its headline.

## Provider and Vendor Integrations

PRs that add or extend a model, media, search or other third-party provider (`area:providers`) get an accept or decline decision from a maintainer within **7 days**, before any code review. To help that decision, the PR should:

- **Show a real call** against the provider (sanitized output, logs or a screenshot), not only mocked tests
- **Say who will maintain the integration** when the provider's API changes

## AI-Assisted PRs 🤖

PRs built with AI tools (Codex, Claude, Cursor, etc.) are welcome! We just ask for transparency and self-review:

- **Mark it** — note in the PR title or description that the PR is AI-assisted
- **AI-review your own code first** — before requesting maintainer review, run an AI code review (e.g. Claude, Codex, Copilot) on your changes and address the findings. This is **required** for AI-assisted PRs to avoid dumping large amounts of unreviewed generated code on maintainers.
- **You are responsible for what you submit** — understand the code, not just the prompt.

Every non-draft PR also gets an automated Codex review on each push; see [Review Threads](#review-threads) for how to handle its findings.

AI-assisted PRs are held to the same quality standard as any other PR. Community members are also encouraged to leave constructive feedback on any PR — peer review helps everyone improve.

## Project Structure

```
OpenMAIC/
├── web/              # Pages, routes and styles of the web app
├── components/       # React components
├── runtime/          # The server: API routes, workers and the public contract
├── host/             # A deployment's own code
├── lib/              # Shared utilities and core logic (i18n in lib/i18n/locales/)
├── packages/         # Workspace packages and vendored libraries
├── public/           # Static assets
└── .github/          # Issue templates, PR template, CI workflows
```

## Reporting Bugs

Use the [Bug Report](https://github.com/THU-MAIC/OpenMAIC/issues/new?template=bug_report.yml) issue template. Include:

- Steps to reproduce
- Expected vs. actual behavior
- Browser / OS / Node version
- Screenshots or error logs if applicable

## Requesting Features

Start a thread in [Discussions → Ideas](https://github.com/THU-MAIC/OpenMAIC/discussions/new?category=ideas) with the problem you want solved and what a good outcome looks like. Issues are reserved for bugs and for ideas that maintainers have accepted.

## Security Vulnerabilities

Please report security vulnerabilities through [GitHub Security Advisories](https://github.com/THU-MAIC/OpenMAIC/security/advisories/new). **Do not** open a public issue for security vulnerabilities.

## License

By contributing to OpenMAIC, you agree that your contributions will be licensed under the [MIT License](LICENSE).
