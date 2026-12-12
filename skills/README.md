# Skills

This directory contains the Markdown skills shipped with OpenMAIC. Each skill's `SKILL.md` is the source of truth for its exact instructions; this document is a map of how the four subdirectories differ, how skills are structured and loaded, and where to find each built-in skill.

## Directory Layout

| Directory | Audience & role | Loader | Environment override |
| --- | --- | --- | --- |
| [`agent-runtime/`](agent-runtime/) | Built-in skills for the Agent Workbench (course planning, teaching styles, editing, imports, and DSL references). Users can invoke them with `/handle` in the composer or let the agent load them on demand. | [`lib/server/agent-runtime/skills.ts`](../lib/server/agent-runtime/skills.ts) | `OPENMAIC_AGENT_SKILLS_DIR` |
| [`classroom/`](classroom/) | Built-in skills used for in-classroom Q&A explanations, independent of the authoring catalog. | [`lib/server/agent-runtime/skills.ts`](../lib/server/agent-runtime/skills.ts) | `OPENMAIC_CLASSROOM_SKILLS_DIR` |
| [`pbl/`](pbl/) | Platform step skills for the PBL v3 teaching harness. Loaded by the server to guide each milestone role and step; see [`lib/pbl/v3/TEACHING-HARNESS.md`](../lib/pbl/v3/TEACHING-HARNESS.md). | [`lib/server/pbl-v3/base-skills.ts`](../lib/server/pbl-v3/base-skills.ts) | — |
| [`openmaic/`](openmaic/) | Standalone external skill packaged for OpenClaw, ClawHub, Codex, DeepSeek, WorkBuddy, and similar agent workbenches to set up, drive, or extend OpenMAIC. | Imported by external agent workbenches | — |

User-authored workbench skills are stored per owner in the database (`@openmaic/storage`) rather than checked into this directory.

## Skill Structure & Discovery

Each skill lives in its own directory (`<group>/<name>/`, or `openmaic/` at the root of this directory) with:

- **`SKILL.md` (required)** — YAML frontmatter followed by the Markdown instructions.
  - `name`: stable identifier matching the directory name (used as the `/handle` in the workbench).
  - `title` or `metadata.title`: display name read by the loader (required for every shipped `agent-runtime/` skill).
  - `description`: summary exposed to the model for discovery and activation.
- **`references/` (optional)** — Detailed sub-documents loaded on demand via the agent's `read` tool so `SKILL.md` stays compact (for example, [`slide-dsl`](agent-runtime/slide-dsl/SKILL.md), [`stage-dsl`](agent-runtime/stage-dsl/SKILL.md), and [`openmaic`](openmaic/SKILL.md)).
- **`outline-constraints.json` (optional, `agent-runtime/` only)** — Machine-checkable outline guardrails (scene count, allowed scene/widget types, type mix ratios, consecutive widget rules) evaluated after outline generation; violations are returned to the agent as diagnostics.

In the Agent Workbench, the system prompt lists only skill metadata (`<available_skills>`). A skill's body enters the conversation only when the agent opens its `SKILL.md` with `read` or when the user preloads it with `/handle`, keeping skill activation durable across crash recovery and session resume.

## Built-in Skills

This index summarizes the skills currently shipped in the repository. Because skills evolve frequently, check the subdirectories directly if a recently added skill is not listed yet.

### Agent Workbench (`agent-runtime/`)

#### Course Planning & Structure

| Skill | Display title | Purpose | Extras |
| --- | --- | --- | --- |
| [`stage-design`](agent-runtime/stage-design/SKILL.md) | 课堂设计 | Baseline workflow for building a single classroom end to end (planning, tool order, roster, narration, and verification). | — |
| [`curriculum-planner`](agent-runtime/curriculum-planner/SKILL.md) | 系列课规划 | Plans multi-stage course series (e.g. multi-day tracks or book-to-series courses) into a shared folder after explicit sign-off. | — |
| [`long-form-sitting`](agent-runtime/long-form-sitting/SKILL.md) | 长课规划 | Plans real-time 25–240 minute sittings into teaching modules with page and narration budgets. | — |

#### Course Formats & Teaching Styles

| Skill | Display title | Purpose | Extras |
| --- | --- | --- | --- |
| [`deep-interactive`](agent-runtime/deep-interactive/SKILL.md) | 深度交互 | Interaction-first courses where learners manipulate simulations, diagrams, code, or 3D scenes on most pages. | `outline-constraints.json` |
| [`deep-research`](agent-runtime/deep-research/SKILL.md) | 深度调研 | Evidence-grounded courses for current or external facts, verified against live sources with a claim-to-source ledger. | `outline-constraints.json` |
| [`lecture-style`](agent-runtime/lecture-style/SKILL.md) | 大师讲授 | Continuous masterclass lecturing carried by dense slides, long argument-building narration, and deliberate checkpoints. | `outline-constraints.json` |
| [`workshop-style`](agent-runtime/workshop-style/SKILL.md) | 互动工作坊 | Hands-on learn-by-doing workshops with frequent exercises/checks and a closing mini-project. | `outline-constraints.json` |
| [`vocational`](agent-runtime/vocational/SKILL.md) | 职业实训 | Occupational and technical training built around real work tasks, equipment state, safety boundaries, and GO/STOP decisions. | `outline-constraints.json` |
| [`teacher-style-clone`](agent-runtime/teacher-style-clone/SKILL.md) | 名师风格 | Captures a teacher's speaking and teaching style from uploaded classroom recordings or handouts. | `outline-constraints.json` |

#### Pedagogical Frameworks

| Skill | Display title | Purpose | Extras |
| --- | --- | --- | --- |
| [`feynman-learning`](agent-runtime/feynman-learning/SKILL.md) | 费曼学习法 | Structures lessons as a Feynman teach-back cycle: explain first, expose gaps, rebuild via Socratic prompts, and transfer. | — |
| [`understanding-by-design`](agent-runtime/understanding-by-design/SKILL.md) | 理解本位设计（UbD） | Backward-design planning around enduring understandings, essential questions, GRASPS evidence, and WHERETO experiences. | — |
| [`spiral-curriculum`](agent-runtime/spiral-curriculum/SKILL.md) | 螺旋式课程设计 | Designs multi-stage series around a core concept spine revisited at increasing depth and abstraction. | — |
| [`k12-core-literacy-planning`](agent-runtime/k12-core-literacy-planning/SKILL.md) | 核心素养教学设计 | Chinese K-12 core-literacy lesson design built around authentic contexts, task groups, and performance assessment. | `references/` |
| [`predict-observe-explain`](agent-runtime/predict-observe-explain/SKILL.md) | 探究课（预测—观察—解释） | Inquiry lessons structured around a Predict–Observe–Explain (POE) cycle grounded in observable evidence. | `references/`, experimental (`0.1.0-experimental`) |
| [`zone-of-proximal-development`](agent-runtime/zone-of-proximal-development/SKILL.md) | 习题课（最近发展区） | Diagnostic assessment-and-practice lessons using independent attempts, targeted review, scaffolding, and fresh checks. | `references/`, experimental (`0.2.0-experimental`) |

#### Parallel Learning Goals & Quality Assurance

| Skill | Display title | Purpose | Extras |
| --- | --- | --- | --- |
| [`learning-to-learn`](agent-runtime/learning-to-learn/SKILL.md) | 学会学习（Learning to Learn） | Weaves learning strategies and metacognition (retrieval, self-explanation, monitoring) into a subject lesson as a parallel goal. | — |
| [`social-emotional-learning`](agent-runtime/social-emotional-learning/SKILL.md) | 社会情感学习（SEL） | Weaves social-emotional learning (empathy, self-management, collaboration, resilience) into a subject lesson as a parallel goal. | — |
| [`fact-check`](agent-runtime/fact-check/SKILL.md) | 事实核查 | Verifies factual accuracy during course creation or returns an evidence-backed review report for existing content. | — |

#### Import, Reuse & Editing

| Skill | Display title | Purpose | Extras |
| --- | --- | --- | --- |
| [`pptx-import`](agent-runtime/pptx-import/SKILL.md) | PPT 导入 | Imports an uploaded `.pptx` into a classroom while preserving layout, inspects/repairs pages, then adds narration and TTS. | `outline-constraints.json` |
| [`style-clone`](agent-runtime/style-clone/SKILL.md) | 名师复刻 | Uses an imported deck as a layout library to teach new content in the original deck's visual system. | `outline-constraints.json` |
| [`page-clone`](agent-runtime/page-clone/SKILL.md) | 页面克隆 | Duplicates an existing model slide with `duplicate_scene` and rewrites each content slot via `patch_stage`. | — |
| [`pro-editing`](agent-runtime/pro-editing/SKILL.md) | 专业编辑 | Revises, restructures, repairs, or polishes pages, quizzes, layouts, and narration in an existing course. | `outline-constraints.json` |

#### Design Laws & DSL References

| Skill | Display title | Purpose | Extras |
| --- | --- | --- | --- |
| [`slide-craft`](agent-runtime/slide-craft/SKILL.md) | 页面设计 | Visual design rules for slides: canvas geometry, text height table, type scale, contrast pairs, spacing, and element choice. | — |
| [`slide-dsl`](agent-runtime/slide-dsl/SKILL.md) | 页面数据结构 | Field-level reference for the slide canvas DSL, JSON Pointer patching, schema validation, specialized elements, and PPTX parity. | `references/` |
| [`stage-dsl`](agent-runtime/stage-dsl/SKILL.md) | 课堂文档结构 | Structural map for `read_stage`, `patch_stage`, and `grep_stage`, routing to references for quizzes, widgets, actions, and PBL. | `references/` |

#### Personal Skill Authoring

| Skill | Display title | Purpose | Extras |
| --- | --- | --- | --- |
| [`build-personal-skill`](agent-runtime/build-personal-skill/SKILL.md) | 创建专属 Skill | Analyzes a user's past classrooms and chats to distill and save a reusable personal course-making skill. | — |

### Classroom (`classroom/`)

| Skill | Display title | Purpose |
| --- | --- | --- |
| [`classroom-explanation`](classroom/classroom-explanation/SKILL.md) | 课堂讲解 | Guides concise spoken explanations with optional simple board work during in-classroom Q&A. |

### PBL v3 (`pbl/`)

Platform step skills loaded by [`lib/server/pbl-v3/base-skills.ts`](../lib/server/pbl-v3/base-skills.ts) for the PBL v3 teaching harness (see [`lib/pbl/v3/TEACHING-HARNESS.md`](../lib/pbl/v3/TEACHING-HARNESS.md)):

| Skill | Display title | Purpose |
| --- | --- | --- |
| [`pbl-tutor`](pbl/pbl-tutor/SKILL.md) | Project tutor | Baseline rules for how a project tutor speaks, uses tools, and works with the workbench across every step. |
| [`pbl-project-opening`](pbl/pbl-project-opening/SKILL.md) | Learn and decide | Opens a project decision and supports self-directed or guided learning in the same conversation. |
| [`pbl-teach`](pbl/pbl-teach/SKILL.md) | Explain the project | Opens a milestone and teaches the concepts required by its decisions. |
| [`pbl-decide`](pbl/pbl-decide/SKILL.md) | Discuss project decisions | Helps the learner weigh offered design decisions without choosing for them. |
| [`pbl-plan`](pbl/pbl-plan/SKILL.md) | Write the implementation plan | Writes `PLAN.md` from submitted decisions and guides learner review. |
| [`pbl-code`](pbl/pbl-code/SKILL.md) | Implement the project | Implements the accepted plan and helps the learner review the result. |
| [`pbl-check`](pbl/pbl-check/SKILL.md) | Tests and quiz | Introduces platform-evaluated tests or quizzes. |
| [`pbl-repair`](pbl/pbl-repair/SKILL.md) | Repair a failed test | Guides project repair after a recorded test failure. |
| [`pbl-explanation`](pbl/pbl-explanation/SKILL.md) | Project explanation board | Teaches with spoken explanations and an optional persistent explanation board. |
| [`pbl-recap`](pbl/pbl-recap/SKILL.md) | Reflect on the project | Reviews the completed milestone based on what was actually recorded. |

### External Agent Skill (`openmaic/`)

| Skill | Purpose | Extras |
| --- | --- | --- |
| [`openmaic`](openmaic/SKILL.md) | Guided SOP for external agent workbenches (OpenClaw, ClawHub, Codex, DeepSeek, WorkBuddy, etc.) covering live demo, local setup, provider keys, classroom generation, and `@openmaic/*` SDK development. | `references/` |

## Adding a Built-in Agent Skill

When adding a new skill under `skills/agent-runtime/<handle>/`:

1. Create `skills/agent-runtime/<handle>/SKILL.md` with valid YAML frontmatter containing `name` (matching `<handle>`), a Chinese display name in `title` or `metadata.title`, and `description`. Quote values containing `: ` so frontmatter parses cleanly.
2. Put bulky lookup tables, theory notes, or optional chapters under `references/` and link to them from `SKILL.md` so the entry file stays concise.
3. Add localized menu titles (`skill.title.<handle>`) in [`lib/i18n/workbench.ts`](../lib/i18n/workbench.ts) and [`lib/i18n/workbench-locales/`](../lib/i18n/workbench-locales/) for all supported locales.
4. Run the relevant tests:
   - [`tests/agent-runtime/skills.test.ts`](../tests/agent-runtime/skills.test.ts) (verifies loading, frontmatter display names, and DSL/vocabulary contracts)
   - [`tests/workbench/workbench-i18n.test.ts`](../tests/workbench/workbench-i18n.test.ts) (verifies localized display names for every built-in skill)
   - For `pbl/` changes, also run [`tests/pbl/v3/base-skills.test.ts`](../tests/pbl/v3/base-skills.test.ts).
