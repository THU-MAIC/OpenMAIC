<!-- <p align="center">
  <img src="assets/logo-horizontal.png" alt="OpenMAIC" width="420"/>
</p> -->

<p align="center">
  <a href="https://open.maic.chat/tagi?ref=github"><img src="assets/tagi-season-banner.png" alt="TAGI Learning Season: Towards Artificial General Intelligence, an open course by Prof. Zhiyuan Liu, Dec 1–31" width="680"/></a>
</p>

<p align="center">
  Get an immersive, multi-agent learning experience in just one click
</p>

<p align="center">
  <a href="https://open.maic.chat/tagi?ref=github"><img src="https://img.shields.io/badge/%F0%9F%8E%93%20TAGI%20Learning%20Season-Dec%201%E2%80%9331-1a4ce0?style=for-the-badge&labelColor=0b1a4a" alt="TAGI Learning Season"/></a>
  <br/>
  <sub><i>Towards Artificial General Intelligence</i>: 12 free lessons by Prof. Zhiyuan Liu, Tsinghua University, in OpenMAIC classrooms. <a href="https://open.maic.chat/tagi?ref=github">Take the course →</a></sub>
</p>

<p align="center">
  <a href="https://lcn6dqn3m0yr.feishu.cn/wiki/CkQSwHFdzibQFvkGzwPcmUOfnXg"><img src="https://img.shields.io/badge/%F0%9F%93%98%20User%20Guide-v1.0.0%20%C2%B7%20English-4F8EF7?style=for-the-badge" alt="v1.0.0 User Guide (English)"/></a>
  &nbsp;&nbsp;
  <a href="https://my.feishu.cn/wiki/UIfKw9Knti0LcKkTxDNcqlUrnzh"><img src="https://img.shields.io/badge/%F0%9F%93%99%20%E4%BD%93%E9%AA%8C%E6%8C%87%E5%8D%97-v1.0.0%20%C2%B7%20%E4%B8%AD%E6%96%87-FF6B35?style=for-the-badge" alt="v1.0.0 体验指南（中文）"/></a>
</p>

<p align="center">
  <a href="https://jcst.ict.ac.cn/en/article/doi/10.1007/s11390-025-6000-0"><img src="https://img.shields.io/badge/Paper-JCST'26-blue?style=flat-square" alt="Paper"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg?style=flat-square" alt="License: MIT"/></a>
  <a href="https://open.maic.chat/"><img src="https://img.shields.io/badge/Demo-Live-brightgreen?style=flat-square" alt="Live Demo"/></a>
  <a href="#-agent-workbench-integration"><img src="https://img.shields.io/badge/OpenClaw-Integration-F4511E?style=flat-square" alt="OpenClaw Integration"/></a>
  <a href="#lemonade-local-ai"><img src="https://img.shields.io/badge/Lemonade-Local_AI-FFD43B?style=flat-square" alt="Lemonade Local AI"/></a>
  <a href="https://github.com/THU-MAIC/OpenMAIC/stargazers"><img src="https://img.shields.io/github/stars/THU-MAIC/OpenMAIC?style=flat-square" alt="Stars"/></a>
  <br/>
  <a href="https://discord.gg/p8Pf2r3SaG"><img src="https://img.shields.io/badge/Discord-Join_Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Discord"/></a>
  &nbsp;
  <a href="community/feishu.md"><img src="https://img.shields.io/badge/Feishu-Community-00D6B9?style=for-the-badge&logo=bytedance&logoColor=white" alt="Feishu Community"/></a>
  <br/>
  <img src="https://img.shields.io/badge/Next.js-16-black?style=flat-square&logo=next.js" alt="Next.js"/>
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=white" alt="React"/>
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/>
  <img src="https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS"/>
</p>

<p align="center">
  <a href="./README.md">English</a> | <a href="./README-zh.md">简体中文</a>
  <br/>
  <a href="https://open.maic.chat/">Live Demo</a> · <a href="#-quick-start">Quick Start</a> · <a href="#lemonade-local-ai">Lemonade</a> · <a href="#funasr-local-asr">FunASR</a> · <a href="#-features">Features</a> · <a href="#-use-cases">Use Cases</a> · <a href="#-agent-workbench-integration">OpenClaw</a>
</p>

## 🗞️ News

- **2026-12-30** — [v1.8.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.8.0): **Standalone Runtime, `openmaic` CLI & zero-setup bundled PostgreSQL** — course generation, workbench conversations, incremental course editing, quizzes, cross-device progress, project studies (programming, guided projects, and role-plays), Native classroom chat, unified materials, and server-side import/export now run through one dedicated Runtime process behind a public OpenAPI contract and TypeScript SDK, alongside the new `openmaic` CLI and bundled PostgreSQL 16 for source checkouts on macOS, Linux (glibc), and Windows (x64). Also adds Olive Token Plan sign-in and in-page subscription/credit purchases, PowerPoint import as editable courses, an editor course-issues panel with "Fix with AI", standardized localized error reporting, a `host/` directory for self-hosted deployments, and Debian slim Docker images on Node.js 24 (read **Breaking Changes** and **Behavior Changes** before upgrading).
- **2026-12-22** — [v1.7.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.7.1): **Provider transport fix** — the shared provider transport now limits the decompressed size of provider responses. A patch release on top of 1.7.0 with no configuration, database or API changes; every deployment should upgrade.
- **2026-12-18** — [v1.7.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.7.0): **A redesigned four-stage PBL classroom & runnable programming projects you can generate yourself** — each project milestone now runs in four learner-paced stages (discuss and decide, review the plan, write and test the code, recap with a quiz) with a mentor, a planner and a coder, whiteboard explanations, code highlighting, an avatar-sized assistant and replies you can pause, resume or interrupt; in the Workbench the agent builds runnable programming projects, checks them in an offline sandbox and publishes them once they pass. Also adds local PPTX extraction, ElevenLabs voice cloning, MiniMax-M4 and Xiaomi MiMo Token Plan presets, and per-model image and video checks (read **Breaking Changes** before upgrading).
- **2026-12-04** — [v1.6.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.6.1): **Workbench attachments, context-limit recovery, per-model video validation & stability fixes** — adds a workbench attachment strip with thumbnails and any-file paste/drop, "Start a new chat" recovery when a conversation hits the context limit, and GLM-5.4 / MiniMax Flash effort controls; removes retired image models and validates Seedance and Kling video options per model (read **Behavior Changes** before upgrading), alongside classroom failure toasts, Pi director loop protection, graceful agent-runtime shutdown, multi-replica PBL sandbox maintenance, and malformed-table rendering fixes.
- **2026-12-02** — [v1.6.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.6.0): **PBL tutor companion & explanation boards, durable video export queue, and package-only slide rendering** — adds a guided PBL tutor companion with project explanation boards, opt-in PostgreSQL video export queuing (`RENDER_DURABLE_QUEUE`), Token Plan quota visibility, workbench voice dictation, and MiniMax voice management; removes the legacy in-app slide renderers and retires legacy provider environment variables and headers (read **Breaking Changes** before upgrading).
- **2026-11-24** — [v1.5.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.5.0): **A brand-new home, redesigned end to end** — the home page becomes the workbench, with the course beside the conversation and one full-screen classroom for learning and editing; now also on phones. Off by default (`NEXT_PUBLIC_WORKBENCH_ENABLED`); one-way upgrade where the agent runtime runs.

<details>
<summary>Earlier releases</summary>

- **2026-11-09** — [v1.4.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.2): **course-level undo** for manual edits and agent runs; sandboxes open to every admitted owner.
- **2026-11-05** — [v1.4.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.1): edits and learner progress kept through background syncs; faster loading on slow connections.
- **2026-11-04** — [v1.4.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.4.0): **PBL v3** — build a working project with an AI tutor, milestone by milestone. One-way upgrade.
- **2026-11-02** — [v1.3.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.3.1): DeepSeek Token Plan (one key for chat, web search and web fetch) and reliability fixes.
- **2026-10-29** — [v1.3.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.3.0): **knowledge base** — uploads kept, foldered and `@`-mentionable; one-way upgrade.
- **2026-10-18** — [v1.2.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.2.1): web research — Kimi, DeepSeek and Firecrawl search, and a hosted `webFetch` reader.
- **2026-10-16** — [v1.2.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.2.0): **server-first is stable** — generation survives closed tabs, models live in `openmaic.yml`, classroom export to PPTX and HTML.
- **2026-10-05** — [v1.1.3](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.3): security — course documents served by `/api/persistence` carry only sanitized slide HTML ([GHSA-6c52-8h4v-5xvg](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-6c52-8h4v-5xvg)).
- **2026-09-28** — [v1.1.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.2): security — provider requests connect only to validated addresses and refuse redirects ([GHSA-g87c-cm4q-cw5x](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-g87c-cm4q-cw5x)).
- **2026-09-27** — [v1.1.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.1): security — hardened MinerU Cloud parsing ([GHSA-cpjc-vgjh-c5jp](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-cpjc-vgjh-c5jp)).
- **2026-09-24** — [v1.1.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.1.0): agentic classroom chat (ask about any slide element, interactive, or whiteboard drawing); settings rebuilt around the course workflow; Token Plan connections.
- **2026-09-15** — [v1.0.3](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.3): security — access-code tokens expire, render-service network policy, pinned audio connections, Next.js RCE patch.
- **2026-09-14** — [v1.0.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.2): security — SSRF and DNS-rebinding fixes, classroom overwrite fix.
- **2026-09-06** — [v1.0.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.1): security and stability; tightens two defaults.
- **2026-08-27** — [v1.0.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v1.0.0): agent workbench, durable sessions, reusable skills, session materials, provider-neutral capabilities.
- **2026-08-14** — [v0.3.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.2): video export hardening, server-backed persistence and asset registry, `@openmaic/generation`, four new locales, FunASR.
- **2026-07-21** — [v0.3.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.1): one-click MP4 export, direct slide editing, smarter "Edit with AI", expanded document parsing.
- **2026-06-28** — [v0.3.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.3.0): PBL v2, "Edit with AI" editor agent, `@openmaic/*` SDKs on npm, relicensed to MIT.
- **2026-06-02** — [v0.2.2](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.2): MAIC Editor Pro Mode, editable outlines, offline classroom export.
- **2026-04-26** — [v0.2.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.1): VoxCPM2 TTS with voice cloning, per-model thinking config, course completion page.
- **2026-04-20** — [v0.2.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.2.0): Deep Interactive Mode — 3D, simulations, games, mind maps, online programming.
- **2026-04-14** — [v0.1.1](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.1.1): language inference, ACCESS_CODE, classroom ZIP export/import, Ollama.
- **2026-03-26** — [v0.1.0](https://github.com/THU-MAIC/OpenMAIC/releases/tag/v0.1.0): discussion TTS, immersive mode, keyboard shortcuts.

</details>

Full history in the [changelog](CHANGELOG.md).

## 📖 Overview

**OpenMAIC** (Open Multi-Agent Interactive Classroom) is an open-source AI platform that turns any topic or document into a rich, interactive classroom experience. Powered by multi-agent orchestration, it generates slides, quizzes, interactive simulations, and project-based learning activities — all delivered by AI teachers and AI classmates who can speak, draw on a whiteboard, and engage in real-time discussions with you. The built-in OpenMAIC Skill works with [OpenClaw](https://github.com/openclaw/openclaw) as well as agent workbenches such as Codex, DeepSeek, and WorkBuddy, so you can generate classrooms from messaging apps like Feishu, Slack, or Telegram, or right inside your IDE.

https://github.com/user-attachments/assets/8f3f1e5f-1468-4e93-8054-afeeea683a61

### Highlights

- **One-click lesson generation** — Describe a topic or attach your materials; the AI builds a full lesson in minutes
- **Multi-agent classroom** — AI teachers and peers lecture, discuss, and interact with you in real time
- **Rich scene types** — Slides, quizzes, interactive HTML simulations, and project-based learning (PBL)
- **Whiteboard & TTS** — Agents draw diagrams, write formulas, and explain out loud
- **[Export anywhere](packages/docs/content/docs/getting-started.mdx#export-a-classroom)** — A `.pptx` that keeps every scene, one offline `.html` file that plays the whole lesson, or a classroom ZIP to move it to another deployment
- **[Agent workbench integration](#-agent-workbench-integration)** — The OpenMAIC Skill supports OpenClaw, Codex, DeepSeek, WorkBuddy, and more — generate classrooms from Feishu, Slack, Telegram, 20+ messaging apps, or your IDE

## 🚀 Quick Start

### Prerequisites

- **Node.js** >= 24
- **pnpm** >= 10

There is no database to install: macOS, Linux (glibc) and Windows (x64) get one with
`pnpm install`. On Alpine Linux and Windows on ARM, use [a database of your own](#your-data) or
[Docker](#docker-deployment).

### 1. Clone & Install

```bash
git clone https://github.com/THU-MAIC/OpenMAIC.git
cd OpenMAIC
pnpm install
```

### 2. Configure

```bash
cp .env.example .env.local            # API keys and server options
cp openmaic.example.yml openmaic.yml  # which models the server uses
```

The copied example needs only `OPENAI_API_KEY` in `.env.local` (or change its provider to one you have a key for); everything else in it is commented out until you want it. `openmaic.yml` declares **providers** (accounts the server can call) and gives each **slot** (a use of AI: the outline, slide content, text to speech, web search, …) a model. Keys stay in `.env.local` and are referenced as `${VAR}`:

```yaml
providers:
  openai:
    preset: openai
    apiKey: ${OPENAI_API_KEY}      # OPENAI_API_KEY=sk-... in .env.local
  anthropic:
    preset: anthropic
    apiKey: ${ANTHROPIC_API_KEY}

slots:
  llm: openai:gpt-5.5              # the default chat model
  course.outline: anthropic:claude-sonnet-4-6
  video: null                      # turn a capability off
```

The slots you write are the server's defaults; users can change them, or connect services of their own, in the app's model settings unless you `lock` them or set `allowUserKeys: false`. The server validates the file at startup and names every mistake by its field (or, for broken YAML, its line).

| To learn about | Read |
| --- | --- |
| Slots, presets, fallbacks, `lock`, `allowUserKeys`, `OPENMAIC_SECRET_KEY` | [Configuration](packages/docs/content/docs/configuration.mdx) |
| Every provider preset and model ID | [Supported models](packages/docs/content/docs/supported-models.mdx) |
| Upgrading: migrate provider variables, `server-providers.yml`, `DEFAULT_MODEL`, `MODEL_FALLBACK` and `MODEL_ROUTES` to `openmaic.yml` or Model Settings | [Migrating from the legacy configuration](packages/docs/content/docs/configuration.mdx#migrating-from-the-legacy-configuration) |
| Which models users may pick: a provider whose key the server holds and that selects an upstream model offers only the models in its `models` list, plus the slot, default and fallback models | [Model authorization](packages/docs/content/docs/configuration.mdx#model-authorization-for-server-managed-providers) |

**Providers & Token Plans:** OpenAI, Azure OpenAI, Anthropic, Amazon Bedrock, Google Gemini, DeepSeek, Qwen, Kimi, MiniMax, Grok (xAI), OpenRouter, TokenDance, Doubao / Volcengine Ark, Tencent Hunyuan / TokenHub, Xiaomi MiMo, GLM (Zhipu), Jina AI (web search & fetch), Ollama, [Lemonade](#lemonade-local-ai) and [FunASR](#funasr-local-asr) (local), and any OpenAI-compatible chat or image API. In **Settings → Token Plan**, you can also connect **Olive** by signing in (no API key required) to cover chat, images, video, speech, transcription, document parsing, web search, and page reading from one subscription, or connect single-key Token Plans (TokenDance, MiniMax, Volcengine Ark Agent Plan, Xiaomi MiMo, Kimi, DeepSeek).

> [!TIP]
> **Recommended setup:** OpenMAIC is at its best with every modality turned on — generated illustrations, narration, video clips, web search, and web fetch. Sign in to **Olive** in **Settings → Token Plan**, or configure a single-key token plan (see the examples below), and choose a fast long-context model such as `deepseek-v4.1-flash` as the default.

<details>
<summary><b>More examples</b>: token plans, Xiaomi MiMo and GLM, Amazon Bedrock</summary>

MiniMax token plan quick example (one key for chat, image, video, TTS and web search; `tokendance` works the same way):

```yaml
providers:
  minimax:
    preset: minimax
    apiKey: ${MINIMAX_API_KEY}

slots:
  llm: minimax:MiniMax-M3
  image: minimax                   # a provider id alone: the plan's default model
  video: minimax
  tts: minimax
  webSearch: minimax
```

TokenDance quick example with a fast long-context default model:

```yaml
providers:
  tokendance:
    preset: tokendance
    apiKey: ${TOKENDANCE_API_KEY}

slots:
  llm: tokendance:deepseek-v4.1-flash
  image: tokendance
  video: tokendance
  tts: tokendance
  webSearch: tokendance
```

Xiaomi MiMo Token Plan and GLM (Zhipu) quick example:

```yaml
providers:
  mimo:
    preset: xiaomi
    apiKey: ${MIMO_API_KEY}
    baseUrl: https://token-plan-cn.xiaomimimo.com/v1
  glm:
    preset: glm
    apiKey: ${GLM_API_KEY}
    baseUrl: https://open.bigmodel.cn/api/paas/v4   # or https://api.z.ai/api/paas/v4

slots:
  llm: mimo:mimo-v2.5-pro
  course.content: glm:glm-5.1
```

Use `https://token-plan-sgp.xiaomimimo.com/v1` or `https://token-plan-ams.xiaomimimo.com/v1` for the Singapore or Europe Token Plan clusters.

Amazon Bedrock quick example:

```yaml
providers:
  bedrock:
    preset: bedrock
    models: [us.anthropic.claude-sonnet-5, us.anthropic.claude-opus-4-8]

slots:
  llm: bedrock:us.anthropic.claude-sonnet-5
```

Bedrock uses AWS environment credentials or the AWS SDK credential provider chain, with the region from `BEDROCK_REGION` (for example `BEDROCK_REGION=us-east-1` in `.env.local`). For temporary credentials, set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN`, or use an AWS profile / role available to the runtime.

</details>

### 3. Run

```bash
pnpm dev
```

Open the address it prints, **http://127.0.0.1:3000**, and start learning! The
first start creates a database for this checkout, and later starts open it again.

#### Your data

Every start prints where the database is, for example
`~/.openmaic/local/<id>/instance`. It belongs to this checkout, so keep the
checkout in the same place.

- **Back up.** Stop OpenMAIC with Ctrl-C, then copy the database and the
  checkout's `data` directory:

  ```bash
  mkdir ~/openmaic-backup
  cp -Rp ~/.openmaic/local/<id> data ~/openmaic-backup/
  ```

- **Restore.** Stop OpenMAIC and put both directories back where they were, on
  the same computer.
- **Use your own database.** Set `DATABASE_URL` in `.env.local` to a PostgreSQL 16
  database. OpenMAIC then leaves the bundled one alone; remove the setting to
  return to it. Courses do not move by themselves: export each one as a classroom
  ZIP first and import it afterwards.

  ```env
  DATABASE_URL=postgres://user:password@127.0.0.1:5432/openmaic
  ```

`pnpm db:up` starts such a database in Docker for development, on `127.0.0.1:5432` (set `OPENMAIC_DB_PORT` for another port). Uncomment the local `DATABASE_URL` line in `.env.local` to use it. It is its own Compose project, `openmaic-dev-db`, shared by every checkout on this machine, with its own container and volume, so it never touches the database of a `docker compose up` stack. `pnpm db:down` stops it and keeps the data.

### 4. Build for Production

```bash
pnpm build && pnpm start
```

Without a `DATABASE_URL` this uses the same database as `pnpm dev`, for you alone
on this computer. A server for other people needs a `DATABASE_URL`.

This starts two processes: the web server, and the Runtime, which runs the
background workers and serves the HTTP API that the web app itself uses
(see [`runtime/README.md`](runtime/README.md)). They stop together, also when one
of them fails. The API listens on `127.0.0.1` and writes its address and a local
token to `data/runtime/connection.json`, or beside the bundled database, readable
by its owner only.

To start and restart them separately, set `DATABASE_URL`, put this in `.env.local`
and start `pnpm runtime` in a second terminal from the same directory:

```bash
OPENMAIC_RUNTIME_PORT=4000
OPENMAIC_RUNTIME_URL=http://127.0.0.1:4000
OPENMAIC_RUNTIME_SERVICE_KEY=   # the output of: openssl rand -base64 48
```

Give both processes the same database, persistent `data/` directory, instance
secret, model configuration, storage settings and feature flags. Keep the
Runtime running: while it is away, creating and following courses answers 503,
and works again once it is back. Remove `OPENMAIC_RUNTIME_URL` to start both with
one command again. More in the [deployment guide](packages/docs/content/docs/deployment.mdx#the-runtime).

The `openmaic` command line uses the same API to create courses without the web
app:

```bash
pnpm openmaic serve                                     # runs the runtime, unless one is running
pnpm openmaic generate "Teach photosynthesis" --follow  # in a second terminal
pnpm openmaic runs confirm <id>                         # confirms the outline
```

A generation goes on in the runtime when the command is closed;
`pnpm openmaic runs follow <id>` shows it again. The CLI also covers courses,
folders, materials, workbench sessions, project studies, exports, model settings,
skills, and learner profiles. See [`cli/README.md`](cli/README.md).

Use a process manager or container to keep the server running so generation can
continue after the browser leaves the page. See the
[Deployment guide](packages/docs/content/docs/deployment.mdx) for the required
configuration and for upgrading from 1.1.x.

### Windows

The steps above also work on Windows (tested on Windows 11, x64), with these
differences. The commands are for PowerShell, including the Windows PowerShell
5.1 that comes with Windows.

- **Copying the examples:** `cp` works in PowerShell. In the Command Prompt use `copy`.
- **Database:** the first start creates it, which can take a minute or two. The database
  programs are not signed. If Windows blocks them, use [a database of your own](#your-data).
- **Backing up:** stop OpenMAIC, then copy the same two directories:

  ```powershell
  mkdir ~\openmaic-backup
  cp -Recurse ~\.openmaic\local\<id>, data ~\openmaic-backup
  ```

  Keep the backup in your own user folder. If OpenMAIC won’t start after a restore
  because other accounts have access, run the two `icacls` commands it prints.

- **Production build:** run the two commands one after the other:

  ```powershell
  pnpm build
  pnpm start
  ```

- **A random key,** where a step says `openssl rand -base64 48`:

  ```powershell
  node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
  ```

- **`pnpm` cannot be loaded because running scripts is disabled:** type `pnpm.cmd`
  instead of `pnpm`.
- **Garbled Chinese when you save or pipe the output of a command:** run
  `[Console]::OutputEncoding = [Text.Encoding]::UTF8` in that window first.

### Docker Deployment

```bash
cp .env.example .env.local
# Edit .env.local with your API keys, then:
docker compose up --build
```

Open **http://localhost:3000**. The stack is two containers, the app and PostgreSQL. Courses, generated media and runtime sessions live in the named volumes `openmaic-postgres` and `openmaic-data`, which survive `docker compose down` and rebuilds; `docker compose down -v` deletes them. To configure models with `openmaic.yml`, create it from `openmaic.example.yml` and uncomment its mount in `docker-compose.yml`; otherwise connect a model service in the model settings once the app is running.

The Compose file is a **personal installation**: it runs in [single-user mode](#server-backed-persistence-postgresql) (every browser sees one shared library) and listens on `127.0.0.1:3000` only. To serve other machines, protect it first:

1. Set a long random `ACCESS_CODE` in `.env.local` ([details](#optional-access_code-shared-deployments)). Without it, anyone who can reach the port owns, edits and can delete the whole library.
2. Before the first start, set `PERSISTENCE_POSTGRES_PASSWORD` to a random value of letters and digits.
3. Publish on the network address:

   ```bash
   OPENMAIC_PUBLISH_ADDRESS=0.0.0.0 docker compose up -d --build
   ```

`OPENMAIC_PUBLISH_ADDRESS`, `OPENMAIC_PORT` and `PERSISTENCE_POSTGRES_PASSWORD` come from your shell or a `.env` file next to `docker-compose.yml`, not from `.env.local`. If you open a personal single-user installation without `ACCESS_CODE` via a custom domain (other than `localhost`, IP addresses, or local network names such as `.local`, `.localhost`, `.internal`, `.lan`, and `.home.arpa`), set `OPENMAIC_APP_ORIGIN` in `.env.local` to your public site URL. Overriding the Compose defaults, rotating the database password and the full upgrade notes are in [Hosting and identity](packages/docs/content/docs/hosting.mdx#docker-compose-as-a-personal-installation).

> [!IMPORTANT]
> **Upgrading a Compose deployment?** PostgreSQL now always starts, the app is published on `127.0.0.1` only, and every visitor is the same single owner. If `.env.local` sets `PERSISTENCE_SHARED_OWNER_ID`, also set `OWNER_SINGLE_USER=false`, or the app refuses to start. Read [Upgrading a Compose deployment](packages/docs/content/docs/hosting.mdx#upgrading-a-compose-deployment) first.

<details>
<summary><b>Slow-network / China build acceleration</b></summary>

Docker builds support two optional build arguments. Both are empty by default,
so the standard command above keeps using the upstream Debian and npm
registries.

- `DEBIAN_MIRROR` is a Debian mirror hostname without `http://`.
- `NPM_REGISTRY` is a complete npm registry URL.

Use public mirror endpoints only. Do not embed usernames, passwords, or access
tokens in these build arguments because Docker may record them in image metadata
or build provenance.

With Docker Compose:

```bash
DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn \
NPM_REGISTRY=https://registry.npmmirror.com \
docker compose up --build
```

For a direct image build:

```bash
docker build \
  --build-arg DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  -t openmaic:local .
```

These arguments do not accelerate Docker Hub pulls, including the Dockerfile
frontend and the `node:24-trixie-slim` base image. Configure a Docker daemon registry
mirror separately if those pulls are slow. The pnpm store cache is reused by the
same BuildKit builder across builds, subject to normal cache garbage collection;
the cache only improves performance and is not required for a correct build.

</details>

### Vercel Deployment (up to 1.1.x)

Serverless deployment is supported up to OpenMAIC 1.1.x. From 1.2.0, course
generation runs on the server in a process that outlives requests, so OpenMAIC
needs a long-running Node.js process with PostgreSQL (the
[Docker deployment](#docker-deployment) or `pnpm start`); Vercel and other
serverless hosts are not supported, and the repository no longer ships a
`vercel.json`. To deploy 1.1.x on Vercel:

1. Fork this repository on GitHub, unchecking **Copy the `main` branch only**.
2. In the fork, set the default branch to `release/1.1.x` (**Settings → General → Default branch**).
3. In Vercel, **Add New → Project** and import the fork. Vercel builds its default branch; configure at least one LLM provider key as described in that branch's [`.env.example`](https://github.com/THU-MAIC/OpenMAIC/blob/release/1.1.x/.env.example).

Such a deployment can move to a long-running host later without losing data:
point the new host's `DATABASE_URL` at the database it used, if it used one,
and serve it at the same address, since browsers keep their data per site; the
courses visitors kept in their browsers are imported the first time each
browser opens the upgraded app. See
[Upgrading from 1.1.x](packages/docs/content/docs/deployment.mdx#upgrading-from-11x)
for every kind of deployment.

### Server-backed persistence (PostgreSQL)

OpenMAIC keeps courses on the server. Course documents, folders, chat history, learner progress, quizzes, learner profiles, runtime sessions, materials, and generated media live in PostgreSQL (media optionally in S3), served through the Runtime (`/api/v1`) and persistence endpoints. The browser keeps only device-local state such as volume, layout, and local caches; **Settings → Clear Local Cache** never touches the server.

- **`DATABASE_URL`** names the database. Compose sets it for you. Without it, `pnpm dev`, `pnpm start` and `openmaic serve` use the [bundled database](#your-data); a deployment, such as the Docker image or a server with an `ACCESS_CODE`, prints the fix and exits with code `1`.
- **Courses an older build kept in the browser** are imported once per browser, automatically, the first time it opens the upgraded app. The browser copy is left untouched.
- **Invalid settings stop the server** at startup with a one-line `[boot]` reason instead of a server that answers every request with `500`.

**Who owns a course.** Every request resolves to an owner, and each owner has its own library. Pick one identity mode:

| Mode | Set | Library |
| --- | --- | --- |
| Single user (default with Compose and the bundled database) | `OWNER_SINGLE_USER=true` | One library for everyone who can reach the server; guard it with `ACCESS_CODE` or loopback |
| Shared team | `PERSISTENCE_SHARED_OWNER_ID=<id>` together with `ACCESS_CODE` | One library for the team behind the access code |
| Anonymous (default with your own `DATABASE_URL`) | nothing | One library per browser cookie; a second browser sees an empty one |
| Your own accounts | owner auth methods registered in `host/server.ts` (`registerHost`) | One library per signed-in account |

Set the mode before the first start of 1.2.0: classrooms that 1.1.x saved as files are imported for the owner configured then. See [Upgrading from 1.1.x](packages/docs/content/docs/deployment.mdx#upgrading-from-11x) for every kind of deployment.

Running OpenMAIC for other people, or embedding it in your own product? [Hosting and identity](packages/docs/content/docs/hosting.mdx) covers:

- [the `host/` directory](packages/docs/content/docs/hosting.mdx#the-host-directory) for keeping deployment hooks, UI providers, proxy rules, and Next.js config out of core files;
- [who can read and write stored data](packages/docs/content/docs/hosting.mdx#who-can-read-and-write-stored-data);
- [asset collection, quotas and S3 egress](packages/docs/content/docs/hosting.mdx#asset-storage) (`ASSET_*`);
- [every startup check](packages/docs/content/docs/hosting.mdx#startup-checks);
- [owner identity](packages/docs/content/docs/hosting.mdx#owner-identity): [single-user mode](packages/docs/content/docs/hosting.mdx#single-user-mode), [registering auth methods](packages/docs/content/docs/hosting.mdx#registering-owner-auth-methods), a [signed-JWT gateway recipe](packages/docs/content/docs/hosting.mdx#recipe-accounts-through-an-identity-gateway-signed-jwt) and [claiming anonymous work](packages/docs/content/docs/hosting.mdx#claiming-anonymous-work);
- [host extension hooks](packages/docs/content/docs/hosting.mdx#host-extension-hooks) for course access, service calls, uploads, error sentences, and asset byte stores.

### Optional: ACCESS_CODE (Shared Deployments)

Protect a deployment with a site-level password in `.env.local`:

```env
ACCESS_CODE=your-secret-code
```

Use a long random value, at least 16 characters from a random generator: it is the only secret guarding the deployment. Visitors then see a password prompt, and every API route is gated too. When it is unset (the default in `.env.example`), `proxy.ts` checks no credential and every route, the API included, is reachable: an unconfigured deployment is not gated, and there is no second enforcement point. The code is remembered for 7 days in a signed HTTP-only cookie; attempts are rate limited only behind a trusted proxy with `TRUST_PROXY_HEADERS=true`. See [Configuration → ACCESS_CODE](packages/docs/content/docs/configuration.mdx#access_code--site-wide-password).

### Optional: Agent workbench and runtime

The workbench, a course-building surface entered from the home page, is off by default. Turn on its build-time entry point and the server runtime; it uses the same PostgreSQL as the rest of the app:

```env
NEXT_PUBLIC_WORKBENCH_ENABLED=true
OPENMAIC_AGENT_RUNTIME_ENABLED=true
```

The agent runs on the `agent` slot, which follows the default chat model unless assigned and needs a model with tool calling:

```yaml
slots:
  llm: openai:gpt-5.5
  agent:
    model: openai:gpt-5.5
    api: openai-completions        # or openai-responses
```

The `agent` slot must not set `thinking.effort`. Its routes and runner tuning are in [Hosting and identity](packages/docs/content/docs/hosting.mdx#agent-workbench-and-runtime).

<a id="lemonade-local-ai"></a>

### Optional: Lemonade (Local AI Provider)

OpenMAIC supports Lemonade as a local, OpenAI-compatible provider for LLMs, image generation, TTS, and ASR. No API key is required.

Run Lemonade locally, then point OpenMAIC to it:

```yaml
providers:
  lemonade:
    preset: lemonade
    baseUrl: http://localhost:13305/v1
  lemonade-tts:
    preset: lemonade-tts
    baseUrl: http://localhost:13305/v1
  lemonade-asr:
    preset: lemonade-asr
    baseUrl: http://localhost:13305/v1
  lemonade-image:
    preset: lemonade-image
    baseUrl: http://localhost:13305/v1

slots:
  llm: lemonade:Gemma-4-26B-A4B-it-GGUF
  tts: lemonade-tts
  asr: lemonade-asr
  image: lemonade-image
```

<a id="funasr-local-asr"></a>

### Optional: FunASR (Local Speech Recognition)

OpenMAIC can transcribe locally through FunASR's OpenAI-compatible server. The built-in provider supports SenseVoiceSmall, Paraformer, and Fun-ASR-Nano and requires no API key.

```bash
python -m pip install torch torchaudio
python -m pip install "funasr==1.4.0" fastapi uvicorn python-multipart
# Add vLLM for Fun-ASR-Nano on NVIDIA GPUs
python -m pip install vllm
funasr-server --device cuda --model fun-asr-nano
```

Point OpenMAIC at the server:

```yaml
providers:
  funasr:
    preset: funasr-asr
    baseUrl: http://localhost:8000/v1

slots:
  asr: funasr
```

Use `funasr-server --device cpu --model sensevoice` for a CPU-only setup. See the [FunASR deployment guide](https://github.com/modelscope/FunASR#deploy) for production options.

### Optional: Local Audio and Video Extraction

OpenMAIC can extract timestamped transcripts and prepared video keyframes locally. Install the system `ffmpeg` package so both `ffmpeg` and `ffprobe` are executable on `PATH`, then assign the `asr` slot (for example FunASR, Lemonade, or OpenAI) as above. The application resolves the executables at extraction time; ffmpeg is not an npm dependency and is not required to start or use OpenMAIC.

If the executables are unavailable, the local extractor is skipped. A configured AliDocMind provider remains available as the cloud extraction path. When neither local ffmpeg extraction nor AliDocMind is available, audio/video materials are marked failed with an actionable setup message instead of hanging or completing with an empty transcript.

### Optional: MP4 Video Export (Render Service)

Exporting a classroom as an MP4, or as a [Hyperframes](https://www.npmjs.com/package/@hyperframes/producer) project to render yourself, needs Chromium + FFmpeg on Node 24, so it runs in an isolated `render-service` container rather than the app.

It's opt-in. Start it with the `video-export` compose profile:

```bash
docker compose --profile video-export up --build
```

The app auto-detects the service via `RENDER_SERVICE_URL` (preset in `docker-compose.yml`) and then offers both in the export menu. Without the service the menu offers only the subtitles. See [`render-service/README.md`](render-service/README.md) for standalone setup and tuning (`RENDER_MAX_CONCURRENCY`, etc.). When upgrading, upgrade the render-service together with the app or before it: render jobs are bound to their owner, and the menu offers no video while the service is older than the app.

### Optional: MinerU (Advanced Document Parsing)

[MinerU](https://github.com/opendatalab/MinerU) provides enhanced parsing for complex tables, formulas, and OCR. You can use the [MinerU official API](https://mineru.net/) or [self-host your own instance](https://opendatalab.github.io/MinerU/quick_start/docker_deployment/).

Declare it in `openmaic.yml` and assign the `document` slot to it: `mineru-cloud` for the official API, or `mineru` with the `baseUrl` of your own instance.

```yaml
providers:
  mineru:
    preset: mineru-cloud
    apiKey: ${PDF_MINERU_CLOUD_API_KEY}

slots:
  document: mineru
```

### Optional: MiniCPM-OCR (Document Parsing)

[MiniCPM-OCR](https://github.com/OpenBMB/MiniCPM-OCR) is a compact open-source OCR model from OpenBMB for text, tables, formulas and layout. Use the hosted API with an API key, or point `baseUrl` at the MiniCPM-OCR web demo from the official SDK (its routes live under `/api`).

```yaml
providers:
  minicpm-ocr:
    preset: minicpm-ocr
    apiKey: ${PDF_MINICPM_OCR_API_KEY}

slots:
  document: minicpm-ocr
```

### Optional: VoxCPM2 (Self-Hosted TTS with Voice Cloning)

[VoxCPM2](https://github.com/OpenBMB/VoxCPM) is an open-source TTS model from OpenBMB with voice cloning. OpenMAIC ships an adapter; run VoxCPM on your own hardware and OpenMAIC will talk to it.

**1. Run a VoxCPM backend.** Three deployment styles, all behind the same OpenMAIC adapter. You pick which one with `options.backend` in `openmaic.yml` (step 2).

| Backend | Endpoint | When to use |
| --- | --- | --- |
| **vLLM-Omni** | `/v1/audio/speech` | OpenAI-compatible speech endpoint, ideal for GPU servers |
| **Python API** | `/tts/upload` | Official VoxCPM Python runtime via FastAPI |
| **Nano-vLLM** | `/generate` | Lightweight Nano-vLLM FastAPI deployment |

See the [VoxCPM repo](https://github.com/OpenBMB/VoxCPM) for backend setup.

**2. Point OpenMAIC at it.** VoxCPM2 runs on your own network, so the deployment configures it in `openmaic.yml` (no API key required); workspaces cannot add it in **Settings → Model Services**:

```yaml
providers:
  voxcpm:
    preset: voxcpm-tts
    baseUrl: http://localhost:8000/v1
    options:
      backend: vllm-omni          # vllm-omni (default) | python-api | nano-vllm

slots:
  tts: voxcpm
```

Voice registration works only on the `vllm-omni` backend; `python-api` and `nano-vllm` send the voice prompt with each request.

**3. Manage voices.** With VoxCPM2 assigned to the `tts` slot, open **Settings → Model Services → Text-to-Speech → VoxCPM2** (the voice manager appears only when `tts` resolves to a `voxcpm-tts` provider). Three voice modes:

<img src="assets/voxcpm/voxcpm-voice-manager.png" width="85%" alt="VoxCPM2 VoxCPM Voices section with Auto, Prompt and Clone modes" />

- **Auto Voice** (default): OpenMAIC generates a voice prompt from each agent's persona at synthesis time. No setup required.
- **Prompt voice**: describe the voice in natural language, e.g. *"warm female teacher voice, calm and encouraging, mid-pitch"*.
- **Clone voice**: upload a short reference audio clip or record one in the browser. The clip is stored in this browser (IndexedDB) and sent to your VoxCPM backend on each synthesis.

---

## ✨ Features

### Agent Workbench

The workbench adds a conversational course-building agent to OpenMAIC.
Its durable sessions run in the Runtime, survive worker restarts, accept follow-up
instructions while running, and stream a replayable event history to the chat
surface.

Where it is enabled, the workbench is the home page (`/`, also at
`/workspace`). Its rail carries search, My courses, the knowledge base, the
conversation and course lists, and an account menu with the language, theme,
model settings and project links; beside it sit a chat pane and a classroom
pane whose open courses stay in tabs (on phones, **Home** and **My** bottom
tabs keep workspace navigation accessible). A classroom opens full screen with
Learn | Edit, an editor header issues list with course-level **Fix with AI**,
and incremental course saving that preserves concurrent edits. Every entry
remains gated by the public workbench flag plus the configured server runtime;
with it off, the classic home page is unchanged.

The agent works through explicit, validated tools rather than editing opaque
blobs:

| Area | Capabilities |
| --- | --- |
| **Plan and organize** | Plan multi-lesson curricula; create courses and folders; rename and move courses |
| **Build and edit** | Read/search the stage DSL; atomically patch scenes; generate, duplicate, insert, delete, and reorder pages; edit narration; inspect and fix course issues |
| **Build projects** | Author runnable Python/Java programming projects, verify them in an offline sandbox, and publish passing snapshots to the four-stage PBL classroom |
| **Use materials** | Upload files; extract documents, audio, and video; search extracted text; read image assets by ID (vision models); fetch web URLs; reuse material media |
| **Create media** | Generate images and videos through configured server providers; generate narration audio |
| **Import and inspect** | Import `.pptx` slides with their layout preserved; render scene previews for visual inspection when available |
| **Configure the classroom** | List available voices, set the agent roster, and clone/register voices when supported by the speech provider |

Built-in skills (see [skills/README.md](skills/README.md)) cover curriculum planning, deep research, interactive,
lecture, workshop, vocational, Journal Style, Papercraft GenUI, and other teaching styles, slide/stage craft,
PPTX import, editing, and style reuse. User-authored skills are stored per owner
and can be created, read, and patched through the Runtime.

### Pluggable Storage

OpenMAIC stores course documents, learner runtime records, progress, quizzes,
materials, skills, and assets on the server in PostgreSQL. The `@openmaic/storage`
package defines swappable stores for those primitives — PostgreSQL-backed
documents, learner runtime, assets, durable agent sessions, session materials,
and user skills, plus browser implementations for embedders — while the server
asset layer can keep bytes in PostgreSQL or S3. Device-local state (volume,
layout, and local caches) stays in the browser.

### Deep Interactive Mode

**Passive listening? ❌  Hands-on exploration! ✅**

As Einstein said: *"Play is the highest form of research."*

While **Standard Mode** focuses on quickly generating classroom content, **Deep Interactive Mode** goes further — creating interactive, explorable, hands-on learning experiences. Students don't just watch knowledge; they adjust experiments, observe simulations, and actively explore how things work.

#### Five Types of Interactive UI

<table>
<tr>
<td width="50%" valign="top">

**🌐 3D Visualization**

Three-dimensional visual representations that make abstract structures more intuitive.

<img src="assets/interactive_mode/3D_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**⚙️ Simulation**

Process simulations and experimental environments for observing dynamic changes and outcomes.

<img src="assets/interactive_mode/simulation_interactive.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🎮 Game**

Knowledge-based mini-games that reinforce understanding and memory through interactive challenges.

<img src="assets/interactive_mode/game_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🧭 Mind Map**

Structured knowledge organization to help learners build an overall conceptual framework.

<img src="assets/interactive_mode/mindmap_interactive.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**💻 Online Programming**

In-browser coding and instant execution for learning by writing, testing, and iterating.

<img src="assets/interactive_mode/code_interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

</td>
</tr>
</table>

#### AI Teacher Guidance

The AI teacher can actively operate the UI to guide students — highlighting key areas, setting conditions, providing hints, and directing attention at the right moments.

<img src="assets/interactive_mode/teacher_action_interative.gif" width="100%"/>

#### Available on Any Device

All generated interactive UI is fully responsive — desktop, tablet, or mobile.

<table>
<tr>
<td width="50%" align="center">

**Desktop**

<img src="assets/interactive_mode/desktop_interactive.png" width="90%"/>

</td>
<td width="50%" align="center" rowspan="2">

**Mobile**

<img src="assets/interactive_mode/phone_interactive.png" width="45%"/>

</td>
</tr>
<tr>
<td width="50%" align="center">

**iPad**

<img src="assets/interactive_mode/ipad_interactive.png" width="90%"/>

</td>
</tr>
</table>

#### Need a More Complete and Professional UI Generation Experience?
If you are looking for a version with richer functionality, stronger interactivity, and deeper optimization for high-quality educational UI production, please visit [MAIC-UI](https://github.com/THU-MAIC/MAIC-UI).

### Lesson Generation

Describe what you want to learn or attach reference materials. PDF, Word,
PowerPoint, spreadsheet, text, image, audio, and video inputs can enter the
material pipeline; configured extractors turn supported sources into content
for generation. OpenMAIC's classic two-stage pipeline handles the rest:

| Stage | What Happens |
|-------|-------------|
| **Outline** | AI analyzes your input and generates a structured lesson outline |
| **Scenes** | Each outline item becomes a rich scene — slides, quizzes, interactive modules, or PBL activities |

<!-- PLACEHOLDER: generation pipeline GIF -->
<!-- <img src="assets/generation-pipeline.gif" width="100%"/> -->



### Classroom Components

<table>
<tr>
<td width="50%" valign="top">

**🎓 Slides**

AI teachers deliver lectures with voice narration, spotlight effects, and laser pointer animations — just like a real classroom.

<img src="assets/slides.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🧪 Quiz**

Interactive quizzes (single / multiple choice, short answer) with real-time AI grading and feedback.

<img src="assets/quiz.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🔬 Interactive Simulation**

HTML-based interactive experiments for visual, hands-on learning — physics simulators, flowcharts, and more.

<img src="assets/interactive.gif" width="100%"/>

</td>
<td width="50%" valign="top">

**🏗️ Project-Based Learning (PBL)**

Choose a role and collaborate with AI agents on structured projects with milestones and deliverables.

<img src="assets/pbl.gif" width="100%"/>

</td>
</tr>
</table>

### Multi-Agent Interaction

<table>
<tr>
<td valign="top">

- **Classroom Discussion** — Agents proactively initiate discussions; you can jump in anytime or get called on
- **Roundtable Debate** — Multiple agents with different personas discuss a topic, with whiteboard illustrations
- **Q&A Mode** — Ask questions freely; the AI teacher responds with slides, diagrams, or whiteboard drawings
- **Whiteboard** — AI agents draw on a shared whiteboard in real time — solving equations step by step, sketching flowcharts, or illustrating concepts visually.

</td>
<td width="360" valign="top">

<img src="assets/discussion.gif" width="340"/>

</td>
</tr>
</table>

### <img src="https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/openclaw.png" height="22" align="top"/> Agent Workbench Integration

<table>
<tr>
<td valign="top">

The OpenMAIC skill package (`skills/openmaic/`) uses the standard SKILL.md format and can be loaded by various agent workbenches — besides OpenClaw, this includes **Codex**, **DeepSeek**, **WorkBuddy**, and others. It is a guided SOP covering the live demo, local setup, classroom generation, and secondary development on top of the `@openmaic/*` SDK.

[OpenClaw](https://github.com/openclaw/openclaw) is a personal AI assistant that connects to the messaging platforms you already use (Feishu, Slack, Discord, Telegram, WhatsApp, etc.). With this integration, you can **generate and view interactive classrooms directly from your chat app** without ever touching a terminal.

</td>
<td width="360" valign="top">

<img src="assets/openclaw-feishu-demo.gif" width="340"/>

</td>
</tr>
</table>

Just tell your agent assistant what you want to learn — it handles everything else:

- **Hosted mode** — Grab an access code from [open.maic.chat](https://open.maic.chat/), save it in your config, and generate classrooms instantly — no local setup required
- **Self-hosted mode** — Clone, install dependencies, configure API keys, and start the server — the skill guides you through each step
- **Track progress** — Poll the async generation job and send you the link when ready
- **Secondary development** — Guide you through building on top of OpenMAIC: create your own app with the `@openmaic/*` SDK (see the extend docs inside the skill)

Every step asks for your confirmation first. No black-box automation.

<table><tr><td>

**Available on ClawHub** — Install with one command:

```bash
clawhub install openmaic
```

Or, in other agent workbenches such as Codex, DeepSeek, or WorkBuddy, import the `skills/openmaic/` folder from the repo (or its zipped archive) into the workbench to use it:

</td></tr></table>

<details>
<summary>Configuration & details</summary>

| Phase | What the skill does |
|------|-------------|
| **Clone** | Detect an existing checkout or ask before cloning/installing |
| **Startup** | Choose between `pnpm dev`, `pnpm build && pnpm start`, or Docker |
| **Provider Keys** | Recommend a provider path; you edit `.env.local` yourself |
| **Generation** | Submit an async generation job and poll until it completes |

Optional config in `~/.openclaw/openclaw.json`:

```jsonc
{
  "skills": {
    "entries": {
      "openmaic": {
        "config": {
          // Hosted mode: paste your access code from open.maic.chat
          "accessCode": "sk-xxx",
          // Self-hosted mode: local repo path and URL
          "repoDir": "/path/to/OpenMAIC",
          "url": "http://localhost:3000"
        }
      }
    }
  }
}
```

</details>

### Export

| Format | Description |
|--------|-------------|
| **PowerPoint (.pptx)** | Editable slides with images, charts, and LaTeX formulas. Interactive, quiz, and PBL scenes can stay in place as placeholder slides with an **Open online** button and a QR code |
| **Resource Pack** | The PPTX plus each interactive scene as a self-contained web page |
| **Offline HTML** | One file that plays the classroom without a network connection: narration with captions, spotlight and laser, slide video, quizzes and interactive scenes; with or without narration |
| **Scripts & Subtitles** | Lecture scripts as Markdown or Word (`.docx`), plus standalone `.srt` and `.vtt` subtitles |
| **MP4 Video / Hyperframes** | Durable server-rendered MP4 video or Hyperframes project archive (requires optional `render-service`) |
| **Classroom ZIP** | Full classroom export (course structure + media) for backup, sharing, or moving between deployments |

See [Exporting a classroom](packages/docs/content/docs/getting-started.mdx#export-a-classroom) for the options, the ZIP that classrooms over 400 MB are saved as, and opening an exported file on a phone.

A classroom ZIP is made and imported by the server, in the background: you can close the page meanwhile (when importing, once the file is uploaded). It may have up to 1 GB, and each audio, image or video file in it up to 200 MB. A ZIP is also a way to move a course between deployments: export it from one and import it on the other. `openmaic export <course-id>` makes the same file on the command line, and with `--format` the other exports.

**Offline / intranet classrooms:** When you export a classroom (`.maic.zip`) or a Resource Pack, OpenMAIC inlines the external assets referenced by interactive scenes (KaTeX, Three.js incl. `three/addons`, Tailwind CDN, Google Fonts, images) into the exported HTML as `data:` URIs. The exported course then plays fully offline after import into an air-gapped/intranet instance — no public CDN is contacted at playback time. Assets that can't be fetched at export time (e.g. CORS-restricted image hosts) are reported and left as URLs. Classrooms exported *before* this feature still reference CDNs and must be re-exported to gain offline support.

### And More

- **Text-to-Speech** — Multiple voice providers with customizable voices
- **Speech Recognition** — Talk to your AI teacher using your microphone
- **Web Search** — Agents search the web for up-to-date information during class
- **Provider controls** — Server-side capability discovery, model resolution, force-off switches, and fail-loud routing keep deployments explicit
- **Course freshness** — Database-triggered per-scene revision counters, freshness events, and targeted scene fetches keep workbench views synchronized
- **i18n** — Interface supports 12 locales across 11 languages: Simplified Chinese, Traditional Chinese, English, Japanese, Korean, Russian, Arabic, Portuguese (Brazil), Spanish (Mexico), French, Vietnamese, and German
- **Dark Mode** — Easy on the eyes for late-night study sessions

---

## 💡 Use Cases

<table>
<tr>
<td width="50%" valign="top">

> *"Teach me Python from scratch in 30 min"*

<img src="assets/python.gif" width="100%"/>

</td>
<td width="50%" valign="top">

> *"How to play the board game Avalon"*

<img src="assets/avalon.gif" width="100%"/>

</td>
</tr>
<tr>
<td width="50%" valign="top">

> *"Analyze the stock prices of Zhipu and MiniMax"*

<img src="assets/zhipu-minimax.gif" width="100%"/>

</td>
<td width="50%" valign="top">

> *"Break down the latest DeepSeek paper"*

<img src="assets/deepseek.gif" width="100%"/>

</td>
</tr>
</table>

---

## 🤝 Contributing

We welcome contributions from the community! Whether it's bug reports, feature ideas, or pull requests — every bit helps.

### Project Structure

```
OpenMAIC/
├── runtime/                    # Standalone Runtime kernel & public /api/v1 contract
│   ├── contract/               #   TypeBox schemas + generated OpenAPI spec & TypeScript SDK
│   ├── handlers/               #   Generations, courses, folders, sessions, materials, studies, exports, settings, plans …
│   └── server/                 #   HTTP/SSE transport, local token & service-key auth
│
├── cli/                        # `openmaic` CLI (client of the Runtime SDK)
├── launcher/                   # Dev/start process supervisor & bundled PostgreSQL 16 manager
├── host/                       # Deployment customization entry points (server, web, proxy, next)
│
├── app/                        # Next.js App Router
│   ├── api/                    #   Web-facing API routes
│   │   ├── v1/                 #     Authenticated forwarder to the standalone Runtime
│   │   ├── generate-classroom/ #     Headless async classroom job submission + polling
│   │   ├── chat/               #     Multi-agent classroom discussion (SSE streaming)
│   │   ├── pbl/                #     Project-Based Learning endpoints
│   │   ├── stages/[id]/        #     Course copy, issues, publish/unpublish, and roster routes
│   │   ├── persistence/        #     Embedded persistence service (Runtime/Document Store HTTP contracts)
│   │   └── ...                 #     access-code, identity, stage-meta, proxy-media, sandbox, parse-pdf, etc.
│   ├── classroom/[id]/         #   Classroom playback & editor page
│   ├── workspace/              #   Agent workbench page
│   └── page.tsx                #   Home page (workbench or classic generation input)
│
├── lib/                        # Core business logic
│   ├── generation/             #   Two-stage lesson generation pipeline
│   ├── orchestration/          #   Agent registry, shared summarizers and types
│   ├── playback/               #   Playback state machine (idle → playing → live)
│   ├── action/                 #   Action execution engine (speech, whiteboard, effects)
│   ├── ai/                     #   LLM provider abstraction
│   ├── api/                    #   Stage API facade (slide/canvas/scene manipulation)
│   ├── store/                  #   Zustand state stores
│   ├── types/                  #   Centralized TypeScript type definitions
│   ├── audio/                  #   TTS & ASR providers
│   ├── media/                  #   Image & video generation providers
│   ├── persistence/            #   Browser/server persistence wiring and PostgreSQL provider
│   ├── server/agent-runtime/   #   Durable runner, skills, materials, and course-building tools
│   ├── export/                 #   PPTX, HTML, script, and video export coordination
│   ├── hooks/                  #   React custom hooks
│   ├── i18n/                   #   Internationalization (zh-CN, zh-TW, en-US, ja-JP, ko-KR, ru-RU, ar-SA, pt-BR, es-MX, fr-FR, vi-VN, de-DE)
│   └── ...                     #   prosemirror, storage, pdf, web-search, utils
│
├── components/                 # React UI components
│   ├── slide-renderer/         #   Canvas-based slide editor & renderer
│   │   ├── Editor/Canvas/      #     Interactive editing canvas
│   │   └── components/element/ #     Element renderers (text, image, shape, table, chart …)
│   ├── scene-renderers/        #   Quiz, Interactive, PBL scene renderers
│   ├── generation/             #   Lesson generation toolbar & progress
│   ├── workbench/              #   Workbench conversation and course-reference UI
│   ├── chat/                   #   Chat area & session management
│   ├── settings/               #   Settings panel (providers, Token Plans, TTS, ASR, media …)
│   ├── whiteboard/             #   SVG-based whiteboard drawing
│   ├── agent/                  #   Agent avatar, config, info bar
│   ├── ui/                     #   Base UI primitives (shadcn/ui + Radix)
│   └── ...                     #   audio, roundtable, stage, ai-elements
│
├── packages/                   # Workspace packages
│   ├── @openmaic/dsl/          #   Versioned course/slide data contract and validators
│   ├── @openmaic/geometry/     #   Shared slide layout and geometry primitives
│   ├── @openmaic/renderer/     #   React renderer for the slide DSL
│   ├── @openmaic/editor/       #   Composable slide editing core and React surface
│   ├── @openmaic/importer/     #   PPTX → OpenMAIC slide importer
│   ├── @openmaic/exporter/     #   OpenMAIC slides and classrooms → PPTX, HTML, scripts and ZIP
│   ├── @openmaic/generation/   #   Generation contracts, pipeline, and prompt assets
│   ├── @openmaic/storage/      #   Browser, HTTP, PostgreSQL, and S3 persistence primitives
│   ├── pptxgenjs/              #   Customized PowerPoint generation
│   └── mathml2omml/            #   MathML → Office Math conversion
│
├── render-service/             # MP4 video export render service (Chromium + FFmpeg, standalone container)
│
├── skills/                     # Built-in runtime skills & external agent skill (see skills/README.md)
│   ├── agent-runtime/          #   Built-in Agent Workbench skills (planning, teaching styles, editing, DSL)
│   ├── classroom/              #   Classroom Q&A explanation skill
│   ├── pbl/                    #   PBL v3 teaching harness step skills
│   └── openmaic/               #   External OpenClaw / ClawHub / IDE guided SOP skill
│       ├── SKILL.md            #     Thin router with confirmation rules
│       └── references/         #     On-demand SOP sections (generation, deployment, extending, …)
│
├── configs/                    # Shared constants (shapes, fonts, hotkeys, themes …)
└── public/                     # Static assets (logos, avatars)
```

### Key Architecture

- **Standalone Runtime & Contract** (`runtime/`, `cli/`) — Dedicated Node process serving `/api/v1/*` with a generated OpenAPI document and TypeScript SDK shared by the web app and `openmaic` CLI
- **Launcher & Bundled PostgreSQL** (`launcher/`) — Supervises the web server and Runtime together and manages a zero-setup local PostgreSQL 16 instance when `DATABASE_URL` is unset
- **Generation Pipeline** (`@openmaic/generation`) — Two-stage: outline generation → scene content generation
- **Agent Runtime** (`lib/server/agent-runtime/`) — PostgreSQL-backed sessions with leased execution, resume/steer semantics, skills, materials, and validated course tools
- **Multi-Agent Orchestration** (`lib/chat/pi/`) — Server-side Pi director loop that hands each classroom turn to agents through `call_agent`
- **Playback & Action Engines** (`lib/playback/`, `lib/action/`) — Playback state machine and action executor (speech, whiteboard draw/text/shape/chart, spotlight, laser …)
- **Storage Layer** (`@openmaic/storage`) — Swappable document, learner runtime, progress, asset, agent-session, material, and user-skill stores backed by PostgreSQL (and optional S3)
- **Host Extensions** (`host/`) — Dedicated customization entry points for auth, hooks, UI providers, proxy rules, and Next.js config without modifying core files

### How to Contribute

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

---

## 💼 Partnerships

This project is licensed under the MIT License, so commercial use is permitted free of charge. For partnership or collaboration inquiries, please contact: **thu_maic@mail.tsinghua.edu.cn**

---

## 📝 Citation

If you find OpenMAIC useful in your research, please consider citing:

```bibtex
@Article{JCST-2509-16000,
  title = {From MOOC to MAIC: Reimagine Online Teaching and Learning through LLM-driven Agents},
  journal = {Journal of Computer Science and Technology},
  volume = {},
  number = {},
  pages = {},
  year = {2026},
  issn = {1000-9000(Print) /1860-4749(Online)},
  doi = {10.1007/s11390-025-6000-0},
  url = {https://jcst.ict.ac.cn/en/article/doi/10.1007/s11390-025-6000-0},
  author = {Ji-Fan Yu and Daniel Zhang-Li and Zhe-Yuan Zhang and Yu-Cheng Wang and Hao-Xuan Li and Joy Jia Yin Lim and Zhan-Xin Hao and Shang-Qing Tu and Lu Zhang and Xu-Sheng Dai and Jian-Xiao Jiang and Shen Yang and Fei Qin and Ze-Kun Li and Xin Cong and Bin Xu and Lei Hou and Man-Li Li and Juan-Zi Li and Hui-Qin Liu and Yu Zhang and Zhi-Yuan Liu and Mao-Song Sun}
}
```

---

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/svg?repos=THU-MAIC/OpenMAIC&type=Date)](https://star-history.com/#THU-MAIC/OpenMAIC&Date)

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).

### Third-Party Components

The repository bundles workspace packages that are **not** covered by the root MIT license and keep their own terms:

- `packages/mathml2omml` — [LGPL-3.0-or-later](packages/mathml2omml/LICENSE)
- `packages/pptxgenjs` — [MIT](packages/pptxgenjs/package.json) (third-party)

When redistributing the repository as a whole, the terms of each bundled package above apply to that package's files.
