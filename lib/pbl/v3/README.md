# PBL v3 learning runtime

For how a teaching step runs — what a model turn is, how a learner leaves a step, which
tools and Skills a role gets, and what a course package may write — see
[Teaching harness](TEACHING-HARNESS.md). It is the authoritative description; this
document summarizes it where needed.
For the dedicated classroom file, execution and recovery controls, see
[Learning workbench and recovery](WORKBENCH.md).
For self-contained `.maic.zip` delivery, see
[Project packages, permissions and verification](PROJECT-PACKAGES.md).
For the pre-course scope audit and its verification boundaries, see
[Course readiness checklist](READINESS.md).
For product-aware Agent guidance and the course-content checklist, see
[Teaching guidance and FS checklist](TEACHING-GUIDANCE.md).
For role-local model budgets, incremental history summaries and recovery, see
[Teaching context and model windows](TEACHING-CONTEXT.md).

This slice opens an installed programming project in the normal classroom, runs
four teaching roles in the existing Agent runner, and persists learning progress
in PostgreSQL. It does not enable generated v3 projects.

## Try the sample

Use the application's existing configuration:

- PostgreSQL through `DATABASE_URL`.
- `OPENMAIC_AGENT_RUNTIME_ENABLED=true` and a configured `agent` model slot.
- A configured shared sandbox provider and durable checkpoint storage.
- Nothing per learner: any owner the deployment admits may start a project. See
  [sandbox authorization](../../server/sandbox/README.md#authorization-and-limits) for the
  caps that bound spend on a public deployment.

Open `/pbl-v3` and choose a Java or Python sample. The classroom first shows the
existing project Hero; Start/Continue uses the same web-fullscreen reveal as v2,
with the v3 workbench inside. Entering the project automatically prepares its hosted
environment; the learner begins the first teaching step with the workbench's start
button, and later steps open by themselves. There is no
learner setup click or deployment choice. Setup failure offers an explicit retry.
The configured sandbox template must have Python 3. New studies combine learning and deciding, planning, implementation with testing, and recap with quiz. The workbench offers actions as soon as the current learner can use them. Decision submission and entering planning are independent. The planner handoff accepts the current saved plan. Passing tests pins the source revision; a successful final quiz completes the project and offers the report.

A PBL scene selects `{ projectV3: { id, version } }`. The server resolves that
reference against installed content. The scene never supplies model credentials,
executable test commands, answers, or authoritative learning state. Existing v1/v2
scenes keep their existing renderer.

## Classroom experience

A PBL project remains a scene inside an OpenMAIC course. Neighboring slides, quizzes
and other scenes provide course teaching; this change does not embed another
OpenMAIC course inside the project. The Hero and expansion layer are shared with
v2, preserving its visual styling, fit scaling and animation. Expansion retains the
same workspace instance; Back to project overview retains the durable study and
local drafts. Hero metadata is an owner-scoped, read-only lookup of the installed
project, using authored copy for Future Self and the two-milestone Python TodoList.
It does not create a study, renew/provision a sandbox, run a model or invoke v2
generation/teaching. Stage counts come from the installed definition.
Scene re-entry reloads durable study state. Dirty file tabs, the unsent reply, quiz
choices and pane visibility are retained per study in tab-local browser storage;
these drafts are not submitted learning records or durable checkpoints.

The reply to a host step-entry wake-up disables thinking so it starts at once, except
in the plan and code steps, where the role first has to produce the artifact. Every
other teaching request uses low effort (`thinkingConfig` in
`lib/server/pbl-v3/runner-tools.ts`); tools have no separate mode.
Report analysis keeps thinking disabled, including on provider model aliases.

V3 teaching has no total learning duration, conversation-round or tool-call-count
ceiling. Each model request has a physical input/output allowance; older history
can be summarized without changing complete saved records. Its tool wrapper retains
explicit cancellation/lease-loss handling without a timer. Its model transport has
no total turn deadline. Each model request has an upstream-silence guard using the
existing 15-minute LLM transport window: received stream parts reset it; local
worker heartbeats and browser SSE do not. Silence produces a retryable request
failure, not proof that the model crashed. Continuous reasoning/output can run
longer than that window. SOCKS5 retains Undici's existing 300-second transport
fallback. A turn is complete when it has a reply. A run that stops with an empty reply,
or that opens a plan or code step without writing the artifact, gets one continuation
pass; a turn that still has no reply fails explicitly and can be retried. Normal
tool/model loops have no count ceiling. See
[Teaching harness](TEACHING-HARNESS.md#a-turn).
Package size/path validation, history pagination, worker admission and writer fences
are independent protections. Non-teaching model/tool policies remain unchanged.

The teaching panel uses the host's existing OpenPBL-derived chat skin, Markdown
renderer and sticky scrolling, with four role identities and ordered turn parts.
One owner-scoped SSE connection updates the teaching conversation, progress and
workbench together, using the existing durable runner log and PostgreSQL notification
bus. Commands and learner messages remain HTTP requests. The browser no longer runs
learning, workbench or environment refresh intervals. Reconnecting receives a current,
bounded replacement snapshot; it never replays a teaching command or restarts a runner.
The stream pauses while the page is hidden and reconnects with bounded backoff after
transport failures. The existing SSE queue and per-owner stream limits remain in force.
Server observation collects provider commands that lack completion callbacks; a slower
idle reconciliation repairs lost notifications and checks environment health. Neither
subscription nor passive observation renews a sandbox or records learner activity. The host's ThinkingBlock and WaitingBar
and the OpenPBL-derived PBL tool cards render a one-line thinking
preview, expandable full thinking text, pre-content waiting, ordered calls and elapsed
times inside role turns. Tool groups start open and remain under manual fold control;
each tool card starts folded. Text snapshots replace earlier snapshots; completed thoughts stop timing
when prose or a tool takes over. Terminal and interrupted turns settle on replay.
Tool cards show the full emitted input, output, progress and display payloads, including
failed results, as plain text. Payloads are not interpreted
as HTML or Markdown or filtered by tool name. Raw replay reads retain at most
512 KiB of historical/tool payloads per role, plus bounded status metadata.
Current assistant prose and thinking remain complete regardless of reply length;
redundant intermediate text snapshots are compacted when reading. Projected parts
share a 512 KiB per-role budget and a 2 MiB aggregate budget, with bounded
turn envelopes and omission summaries outside those payload budgets. Recent payloads are kept whole. Oversized
or older content outside the budget is explicitly marked as omitted, including in
an expanded tool card; complete events remain in durable storage.
Recent conversations span the current milestone roles and project mentor; older
records remain saved; the completion report uses bounded excerpts. Explicit sends re-anchor the conversation;
reading older messages does not force scrolling to the bottom.

Stage guidance, selected decisions, the next-step button and quiz actions use the
server's progress/actions. Quiz answer drafts are scoped to their milestone/stage.
Reports summarize retained test/quiz/reflection results and link to historical
evidence without claiming that old test results certify subsequently edited files.

The workbench has two layouts, selected by `OPENMAIC_PBL_V3_WHITEBOARD`.

- **Whiteboard on.** The work keeps the whole area. The role is a companion at a corner
  of it (`companion-layer.tsx`): its bubble carries what it is saying, the current step's
  task (decision form, quiz, test result), the step's primary action (the next-step
  button, or Run tests) and the learner's reply box. The full conversation is put away
  at first and opens as a floating window or docks as the right-hand panel. The
  whiteboard is a window over the work: it is out of view until the role draws on it or
  calls for it, steps aside while the role points at code or the application, and can
  be put away or brought back with the header's whiteboard toggle. Each step starts with
  the whiteboard away.
- **Whiteboard off.** The IDE is on the left and the teaching assistant on the right.

In both layouts docked panels have adjustable widths, and header controls show or hide
the code area and the assistant. The IDE includes an authorized file tree, Monaco
editor, per-file tabs and drafts, and build output. Shell controls are disabled for
the current activity. Projects declaring `runtime.application` expose an isolated, collapsible application
panel between the IDE and assistant, with a header control to reopen it. The assistant keeps its conversation scroll separate from stage controls and
the message composer. Enter sends; Shift+Enter inserts a line. Workspace keystrokes
do not trigger classroom shortcuts.

The v3 scene fills the host canvas rather than inheriting a slide's 16:9 constraint.
Short containers scroll a minimum usable workbench; narrow containers stack IDE and
assistant. Expanding and returning preserves the mounted editor and chat drafts.
File switches preserve unsaved buffers. Unsaved files block execution and teaching
handoffs until saved or explicitly discarded; changing environments preserves drafts
and verifies each dirty tab against the recovered file before resuming saves. A
matching base hash or an observed submitted value can reconnect the draft; a real
file conflict keeps the draft and never silently rebases over recovered work.
The editor names the recovered-base conflict and offers to copy the retained
draft before the learner explicitly discards/reloads and reconciles the changes.
Pending edits must finish saving before execution or an automatic recovery snapshot. Browser drafts
survive scene return and same-tab refresh; closing the tab, clearing browser storage
or using another browser is not a save. If storage is unavailable, a visible warning
asks the learner to save or copy their work before refreshing or leaving.
All controls use the existing workspace routes, permissions and version checks.
An explicit progress conflict refreshes the study and retains the draft for a new
save request. Confirmed file conflicts also discard the rejected request identity,
but never replace the draft's observed hash: concurrent file changes still require
reconciliation. Environment-unavailable/changed rejections refresh environment state
and release the rejected request identity. Recovery uses a fresh request after
verifying the file; late outcomes from the old environment cannot freeze its
replacement. Unknown save outcomes in the same environment retain the exact request
for explicit retry.
When teaching input is blocked, the composer explains the pending request, active
reply, unavailable environment, unsaved files or unfinished opening. Environment
restoration and failed-opening retries are available beside the draft. These
actions preserve the message and never submit it automatically.

A compact status strip above the composer shows the milestone and current activity. Its task drawer opens upward in every step: it begins with
the current milestone's goal and outcome and adds the current step's details (decisions,
artifact status, tests or quiz); closing it preserves answer drafts and never displaces
the composer. Once the next-step button is available and no role is running, the strip
says so and names the button.
The project introduction belongs to the first teaching step, not an extra step.
When the learner starts the project, and after each stage transition, the browser sends
`begin` once the environment is ready, and the active role opens the step once through
the existing runner. Durable stage-entry
events supply conversation dividers on replay. Opening wake-ups are explicitly
system-originated: they are not shown as learner messages and are never treated as
learner input. Reloads reuse the current role and its saved history and position; a
failed opening uses the normal retry path.
The scene uses OpenPBL's blue-gray/green palette in dark mode and its light counterpart,
scoped to the workbench and following the host theme. Project web applications and their API contracts are supplied by the course package;
the registered application profile and deployment gateway must support them.

Monaco is loaded only in the browser. Install/dev/build copy its bundled assets to
`public/code-editor/vs`; Docker copies these with the application's public directory.
No third-party editor CDN is required. Source hashes, stage gates, file durability
and recovery still come from the existing backend.

### Teaching protocol

[Teaching harness](TEACHING-HARNESS.md) is the full description. In short:

- A tutor's reply is ordinary streamed text. A turn is complete when it has a reply. No
  tool reports progress, registers a question or completes a step.
- Starting a four-stage project makes its authored decisions available immediately.
  Learners can submit a decision during the opening or a later reply. Planning becomes
  available after the opening is delivered and all decisions are saved. Learners can
  resume a stopped opening with their decisions in place. The planner's saved plan
  and summary unlock implementation. Learners can
  keep discussing before choosing to advance when the tutor is idle.
- Implementation includes formal testing and repair. A passing result on the current
  source unlocks recap. The mentor's opening unlocks the quiz. A full score is shown in the mentor's
  closing message. The learner chooses when to start the next milestone. The final full score
  opens the report invitation directly.
- An application with snapshot tests and no prepare step can use a standalone
  `<milestone>-evidence` case with the public success line `PASS <milestone>-evidence`.
  The case checks a completed run against the current files. The initial suite
  preserves all diagnostics. If that case returned a mismatched result, a retry
  on identical files checks it first. A missing result, a pending run and a
  completed reply that falls short can all fail this check. In each case the
  runner keeps the previous verdict. When this is the only failure, the learner
  and coder see the course's public hint for the check, if provided. The coder
  should diagnose the result before editing files. Once ready, the remaining checks
  run in the same snapshot and the host verifies the complete receipt as usual.
- In a plan or code step the click accepts the version that is saved: the host reads
  the files, checks them (`assertArtifactExit`), records that version and saves a
  checkpoint before advancing. A later change to those files clears the recorded
  results that depended on them, and the exits of later steps recheck the actual file
  fingerprint.
- How a step runs belongs to the platform: the Skills under `skills/pbl/` are placed in
  the system prompt by `lib/server/pbl-v3/base-skills.ts`. What a step teaches belongs
  to the course: its guidance follows the platform Skill for that step, all at once and
  in the authored order. `teaching-sections.ts` holds that guidance for the built-in
  samples.
- The project welcome is part of the first milestone's first step:
  `definition.intro.say` reaches that step's role as its introduction. It never becomes
  a step zero.

Public assets contain no private course decisions, tests, reference answers or
milestone-specific material.

Most workbench copy is provided in English and Simplified Chinese, with the other locale
bundles keeping the English text. The copy about leaving a step (step hints, exit
refusal messages, the finish-project label) and the no-reply failure message are
translated in every bundle.

## Execution and persistence

- `domain/` preserves the teaching state machine, artifact projection, decision
  records, quiz judging, and completion gates. Fixed model credentials and old
  host/release-upgrade orchestration are not used.
- `lib/server/pbl-v3/catalog.ts` contains the public installed samples. Course assets
  are separate from the runtime. This slice deliberately exposes no arbitrary
  project upload or model-generated executable configuration.
- `lib/server/pbl-v3/store.ts` registers versioned PG migrations through the
  existing bootstrap mechanism. Study identity is unique per owner/classroom/scene;
  project version is pinned. State, ordered events and command receipts commit
  together. Remote operations retain request IDs for retry.
- Each role has a real durable Agent session. Mentor context spans the project;
  other roles are scoped to a milestone. A server-side binding selects the teaching
  prompt and tools in the existing runner. Teaching sessions do not receive course
  editing, browsing, media generation, or general shell tools.
- Role session IDs are reserved for the learning runtime. The ordinary chat list,
  status projection and event stream omit them, and the chat deletion server action
  refuses them. Generic detail, title, message, cancellation and per-session event
  endpoints return 404 for teaching IDs; only the learning API controls them. A previously deleted role is recreated on the next learning message;
  progress, opened steps and files remain, while that role starts a new conversation.
- The runner owns leases, attempt fences, background execution, cancellation,
  durable messages and reconnection. There is no additional process or worker pool.
  Its existing concurrency limit applies. Teaching has no application-defined total
  duration or tool-call limit; cancellation, lease ownership and response-idle
  detection remain in force.
- Cancellation uses an owner-checked control path outside the learning lock and
  accepts stale progress revisions. Failed/cancelled turns have a visible status
  and an explicit retry through the existing runner. Retry reuses the original
  input and creates no new learner message. Raw provider errors are
  replaced with fixed public failure categories.
- Role tools recheck binding, stage, owner, lease and expiring sandbox delegation.
  The planner writes only `PLAN.md`; the coder writes it only while repairing after a
  failed test. File writes compare an observed hash
  under the sandbox mutation lock. A pending write clears the recorded results that
  depend on the file (review completion, tests, quiz, recap) before crossing the
  network.
- A teaching turn is complete when it has a reply; no tool reports progress or
  completes a step. The learner leaves a step with its next-step button, and at that
  click the server validates artifacts, tests and quiz from its own records and file
  snapshot. In a tutor-led step the button is offered once the host has recorded that
  the tutor's opening reached the learner (`stage.opened`). See
  [Teaching harness](TEACHING-HARNESS.md).
- Tests run as sandbox background commands, with stable IDs and explicit result
  collection. Changed input invalidates the result; unknown execution is not a
  failed student test. Learning progress survives page refresh independently of
  the execution environment. File durability requires a successful checkpoint.
- Learner commands, file access and tools renew the environment, throttled to
  once per 20 seconds. Passive SSE snapshots do not renew it, count as learner
  activity or change the learning revision. Provider uncertainty leaves progress
  readable and does not authorize another allocation. Idle/close lifecycle policy
  remains the provider lifecycle workstream.
- Entry setup automatically reconciles an unavailable environment and restores
  the latest checkpoint into a new allocation for the same study/workspace. Its
  allocation ID is durable before provisioning, so retries reuse it. Old role
  grants and pending evaluations cannot carry over to the replacement. Restored
  files are checked against plan content and code/test fingerprints; stale
  dependent evidence is cleared and the active milestone returns to the earliest
  affected step. Setup runs once per observed environment on entry; failures require
  **Retry project setup**, rather than an unbounded background retry. An already-ready
  environment is reused. Completed projects do not prepare a sandbox merely to read
  a report. With no checkpoint, starter files are restored and the UI says so.
  Work after the last successful checkpoint cannot be recovered.
- Discussion at the decision stage is optional. Submitted decisions remain
  mandatory, and a running role still blocks progression.
- Reflection receives the saved test status/feedback and tested workspace revision,
  plus the learner's quiz score and attempt summary. Internal diagnostics and
  answer keys are excluded from this evidence projection.
- The workspace rejects stale file-load responses after file selection changes.
  Quiz scores and retry guidance remain visible after refresh.

## Learning workspace contract

The installed classroom sample and teaching role tools use this contract. It adds
no tables, workers, provider, or configuration switches.

- **One server-side mutation boundary.** `pbl-<study UUID>` is reserved for learning
  workspaces. Generic sandbox file writes, commands, terminal input/creation,
  desktop input, delegation, checkpoint mutation, restore, deletion and preview
  access are rejected with `PBL_WORKSPACE_MANAGED`. Checks use the environment's
  stored owner/workspace binding. Creation also checks the reserved namespace,
  preventing allocation before the learning runtime establishes its request ID.
  Existing preview tickets are checked on use. Ordinary workspace IDs are unchanged.
- **Narrow internal access.** Owner-checked learning commands and leased role tools
  enter a server-only workspace scope while holding the existing study lock. Owner-bound
  periodic maintenance also enters a checkpoint-only scope: capture/upload uses a separate
  checkpoint mutex, while publication briefly locks the study and environment, revalidates
  the file generation and writers, and atomically commits the head and recovery metadata.
  Execution reconciliation is short database control traffic outside Study admission. It locks
  Agent rows before the Study row. Learner inactivity alone cannot cancel queued/running
  Agents. Explicit release/discard intents still fence retired workers and record
  irreversible discard intent before their destroy-only scope. Fresh readiness, teaching
  commits and checkpoint publication reject that discarded binding, including stale callers.
  Scope matches owner, workspace, current/recovery environment IDs and specific
  operations; it expires when the awaited action ends. Stage, role and
  optimistic revision checks still run before mutation. No HTTP parameter creates
  this scope. Lock order remains study then sandbox; the sandbox layer never takes
  a study lock. Observations, renewal, command cancellation and terminal closure
  remain available for diagnosis/cleanup.
- **Content versions, not save clicks.** Editor saves and role writes validate the
  observed hash under the same environment lock. Identical text is a no-op for
  evidence and provider writes. A stale hash is rejected even when the submitted
  text happens to equal the current file. A real change commits dependent evidence
  invalidation before provider I/O, so a lost write acknowledgement cannot preserve
  a stale pass. Learner command receipts may still increment the progress revision;
  this does not change the content fingerprint. Reload the file after an ambiguous
  write before submitting another edit.
- **One source set.** File reads, learner/role edits, accepted-version/test fingerprints and
  recovery use the installed project's source policy. Existing packages keep their
  closed starter-file set. Optional trusted `sourceRoots` name relative directories
  without trailing slashes; supported text source files below them participate in
  evidence, including additions/deletions. Traversal, dependency/build directories,
  more than 256 files and snapshots above 1 MiB are rejected/excluded as appropriate.
  This is evidence scope, not a filesystem sandbox or a new file-management UI.
- **No evidence from a moving workspace.** Before a source snapshot or checkpoint,
  observe managed commands and terminals. Running/unknown commands and nonclosed
  terminals block it until explicitly stopped and reconciled. This covers sessions
  created before these restrictions. The periodic backup alone tolerates a running
  application; it records no evidence, and recovery re-fingerprints what it restores. It does not detect unmanaged child processes
  or replace OS isolation. PBL terminal/preview support stays unavailable through
  generic controls until the dedicated teaching-aware workbench is implemented.
- **Recovery handoff stays small.** Keep the existing durable allocation ID,
  checkpoint revision and `progressReset` result. Recovery compares the same source
  fingerprints and clears stale active-milestone evidence. Cross-milestone recovery uses checkpoint position metadata and revalidates restored content; workspace stop/save/restart controls are delivered by the merged workbench.

## Complete learning experience

The host keeps four logical roles inside the existing Pi runner and persists learning
state, role bindings and evidence in PostgreSQL. No per-student runtime process or
second orchestration service is introduced. Old OpenPBL behavior informs the teaching
contract; its release synchronization and runtime topology are not copied.

| Capability | Implementation and boundary |
| --- | --- |
| Teaching / discussion | The opening covers the project's outcome, milestone goals, concepts and engineering decision. The learner can submit, ask about any topic, or follow the course's guided sequence. Role context stays owner- and milestone-scoped. |
| Plan and code | The planner writes `PLAN.md` and the coder writes the source when the learner enters the step. The learner reads, asks for changes, and accepts the saved version with the next-step button. Incremental PLAN keeps the full prior accepted prefix, even if report excerpts are clipped. |
| Build before leaving the code step | Configured projects expose `run_build` / `collect_build` and a learner build button. Where the stage sets `compileBeforeReview`, a successful build must match the current source fingerprint; with a pending or failed build the exit is refused (`PBL_EXIT_BUILD_REQUIRED`). |
| Leaving a step | At the learner's click the host reads a fresh file snapshot, checks it, records the accepted version and saves a checkpoint before the transition. A refused click says what is missing; the learner asks the role to fix it and clicks again. |
| Tests | A host-owned parent driver runs independent child checks and requires every expected result. A student module exiting with code 0 cannot pass by suppressing assertions. |
| Cross-milestone | The same workspace and PLAN continue; project roles change context. Checkpoints record the saved milestone/stage; recovery clears downstream gates if saved work predates current progress. |
| Report | Available after the learner gets every answer right in the final milestone's quiz and the host saves completion. Opening the report requests an analysis whose result and evidence are saved. Returning to the workbench and reopening reads the saved report even when the sandbox is offline. |

PBL v3 is pre-release and does not preserve obsolete development-course definitions.
Stored studies predating the four-stage journey keep their original seven positions. The project welcome is delivered inside
its first teaching step, without an independent intro stage or teaching binding.
Local fixtures may be recreated when their schema changes; the runtime does not
migrate obsolete study or welcome states.

The accepted final quiz submission completes a four-stage project. Report reads wait
until the last Agent turn has finished persisting, then use the completed study revision.
The saved report is
a fixed completion snapshot: GET never calls a model, repeated report actions reuse
it, failed/stale generation is retryable, and attempt fencing prevents a late result
from replacing a newer retry. Completed studies reject further learning mutations.

Report reads retain at most 1,000 orchestration records, 1,000 saved edit/artifact
records and 1,000 conversation events across at most 1,000 role bindings. Queries
omit payloads over 32 KiB before transferring them to the app. Each displayed
record is limited to 12,000 characters, with an 80,000-character budget per
category (240,000 total), prioritizing recent evidence and marking omissions.
After selection, persisted timestamps interleave edits/snapshots with orchestration
events. The report's conversation view interleaves milestone roles and the shared
mentor by message time; analysis uses that same ordering across all evidence and
messages. Citation IDs remain tied to their source records when display order changes.
The complete append-only history remains stored. Quantitative counts are computed
over the full snapshot in SQL, independently of excerpt limits; assistant turns
count completed text messages, excluding thinking and tool/protocol events.

The source set, stage locks, writer-idle checks and ordinary sandbox restrictions
remain the shared contract above. The merged workbench supplies file management and
execution/recovery primitives. The current activity hides learner shell controls and
removes manual checkpoint UI; optional application previews use only declared launch commands and ports. Automatic recovery snapshots
remain internal. Both the shared workspace contract and workbench are now in
`integration/shared-sandbox`. This learning change retains their access, version and
recovery boundaries while adding the teaching journey. Repeat combined real-provider
checks before accepting the complete classroom journey.

### Installed public samples

`/pbl-v3` selects `greeting-python-lab@1.1.0`, `greeting-java@1.1.0`, or the original
`greeting-python@1.0.0`. The two current projects each contain two milestones, each with teaching, decisions,
planning, coding, tests, quiz and recap. No exploration milestone is appended. They test retaining earlier behavior while adding input
normalization, and keep one evolving PLAN.md. Their materials are public examples;
no private Java course assets or answer bundles are published here.

Runtime images need Python 3 and a POSIX shell for the shared provider and assessment
driver. The Java sample additionally needs a JDK with `javac` and `java` (validated
locally with JDK 17). Trusted build commands and expected outputs live only in the
server catalog; scene content contains an installed project/version reference.

The parent assessment driver improves correctness, not hostile-code isolation:
student code runs under the sandbox identity and is not a secure examination system.
Public feedback is bounded. Compile success is distinct from test success.

### Verification

```sh
PG_CONTRACT_URL=postgres://... pnpm exec vitest run tests/pbl/v3 --maxWorkers=4
pnpm exec playwright test e2e/tests/pbl-v3-workspace.spec.ts
```

The PG suite drives actual role tools and the Pi loop, uses real local Python/Java
execution, and covers both complete sample journeys, turn completion and continuation,
refused and accepted exits, repair, compile gates, earlier-plan preservation,
completion-gated reports and workspace recovery. Turn verdicts, the exit checks, the
state machine's exits, the prompt layers and the platform Skills have their own unit
tests (`teaching-turn.test.ts`, `stage-exit.test.ts`, `transition-exit.test.ts`,
`teaching-prompt.test.ts`, `base-skills.test.ts`).
Model transport and cloud provisioning are replaced by fixtures. The browser suite
uses the real classroom entry and persisted sample document but fixtures the learning
API; it checks rendering, report navigation and progress/file-response races.
Neither suite establishes live-model/live-provider acceptance.

On an authorized test installation, verify both languages through teaching, decisions,
plan, code, tests, quiz and reflection across both milestones. Combine
with the workbench change to exercise edit → run → stop → save → accept → test →
next milestone → expire/recover. Inspect that restored files and current gates agree;
historical report entries should retain their original versions. Finish the project from
the final quiz, open the report, return to the workbench, and reopen the same
report while the sandbox is unavailable. Earlier milestones and a chat message must not
open a report.

The report below is from the local classroom browser fixture, with saved evidence supplied by the test API.

![Learning report in the classroom](screenshots/report.png)

### Remaining delivery boundary

Live-provider/model acceptance, the private full Java curriculum and its operational
Preview remain separate delivery work. General course/project generation, SSH and
local Docker providers are not added here. The legacy `course` stage schema is not
an installed sample feature. The previous standalone platform embedded its introductory
course; OpenMAIC instead hosts PBL alongside other course scenes. No nested-course
adapter or browser-reported course-completion shortcut is added. Course content
assembly remains separate from the project learning flow.

The #1951 follow-ups for evaluator false passes and completion-before-validation are
addressed here. Dedicated workspace controls are provided by the merged workbench;
real-provider concurrency and capacity remain acceptance work. Shared no-op saves,
mutation scope and source policies remain supplied by the parent workspace contract.

A teaching, planning, implementation or reflection turn finishes with the tutor's reply.
The runner makes at most one continuation pass, for an empty reply or for a plan or code
step opened without its artifact, using a request-only instruction and the same real
input; a turn that still has no reply is an explicit retryable failure. Retry and worker
takeover follow the same rule, and no synthetic learner input is added. The learner
explicitly chooses when to enter planning, implementation and recap. The host validates
the relevant evidence each time. A fully correct intermediate quiz unlocks the next milestone's entry. The final full score completes the project. An incorrect answer keeps the quiz open for revision.

Assessment steps are driven by their controls, not by the conversation.
The task bar runs tests directly and shows a running indicator or the saved verdict without
opening the drawer. Terminal runs are collected automatically, including on refresh; a failed
collection offers an explicit retry. Collection names its evaluation ID, is idempotent after
saving, and rejects a stale request for a different pending run. The drawer shows safe per-case
results. Hidden test programs, expected values and raw provider/runner tracebacks are omitted.
A missing or invalid receipt is an evaluation error, not an implementation failure. A new
pending run takes precedence over an earlier pass; only a saved current verdict unlocks
the next-step button.

### Saved project report

The report route enforces study ownership and whole-project completion for both reads
and generation. GET never calls a model. The button's POST uses the configured,
authorized agent model slot, makes a bounded call, validates structured findings and
saves the completed document in PostgreSQL. Duplicate clicks share the current attempt;
refreshing/reopening reads the saved result. Failed or abandoned attempts can be retried
explicitly. A failed model request does not erase learning records or undo completion.

The existing event and agent stores retain decisions and revisions, all test and quiz
attempts, real learner messages and assistant replies. Append-only evidence
also records learner/assistant file edits, workbench operation admissions, a complete
source snapshot for every accepted plan or code version and a final source snapshot. Source snapshots retain the
runtime's 1 MiB bound. Terminal keystrokes are not a separate learning metric; arbitrary
shell edits are captured by the subsequent accepted/final snapshot, not per keystroke.
No-op saves are not counted as edits. Code changes are compared against the preceding
saved snapshot. Report presentation reads bounded recent excerpts from durable
history, with explicit omission indicators and full-snapshot SQL counts.

Counts describe recorded activity, not scores or proof of understanding. Qualitative
findings cite saved records; strengths, corrections and collaboration claims also require
an exact learner quote. Unknown references or invented quotes are rejected. The bounded
analysis samples across the journey and explicitly marks omitted/shortened inputs;
missing historical records cannot be reconstructed. Raw thinking, system stage openings,
private course protocols, expected test answers and internal workspace fingerprints are
excluded from the report. Accepted/tested versions are labeled v1, v2, etc. in
chronological order; matching saved snapshots reuse those labels. Source edits that
were never accepted receive no version label.

### Private evaluation material

The sandbox receives only executable case inputs and observation support files. Expected
stdout stays on the host. The runner returns a SHA-256 digest of actual stdout, exit code
and a bounded reason for each installed case; the host compares digests against its own
expected values. A sandbox-supplied `passed` flag is not a verdict. Evaluation descriptor
JSON, rubric files and declared answer keys are not staged as execution resources.
Course authors must put expected results in the host-owned case descriptor, never in
sandbox support scripts. This removes answer disclosure through process arguments and
staged descriptors; the cooperative shell remains unsuitable as a hostile-code exam
boundary. PBL thinking bars retain the full emitted text in both streaming and replay; their
compact preview expands in place, matching OpenPBL. Replay presentation follows
the aggregate bounds above without clipping the retained payloads.

An assessment may declare `decisionInputs: ["choice-id"]` to consume selected option IDs
from formal decisions in its own milestone. The host binds these at test dispatch and
freezes them in the existing evaluation command receipt; retries reuse that command.
Support processes receive the JSON object in `OPENMAIC_PBL_DECISIONS`, replacing any
inherited value. Free-text answers and rationales are excluded. Read this snapshot before
importing learner code; do not derive expected behavior from editable plans or settings.
Packages cannot supply the host-only `decisionContext`. This opt-in feature requires
`pbl-v3-decision-context@1`; assessments without it retain their existing behavior.

### Execution and lifecycle handoff

See [the execution contract](../../server/pbl-v3/execution-lifecycle.md) for persisted
request failure codes, retry semantics, active-turn protection and the lifecycle
owner's remaining validation work. No new top-level Agent status or storage migration is needed.

### Optional learner application

A Python course package can declare `runtime.application` with `title`, a learner-facing
`description`, `argv` (starting with `python3` and an existing relative `.py` starter
entrypoint), `port` (1024–65535 except 49983), and a loopback-only `healthPath`.
Export/import requires `pbl-v3-application@1`; earlier packages keep their existing UI.
This is a runnable learner artifact, not a generated deployment service or a terminal.
Keep its UI/protocol guide in role-bound course documents. Protect supplied entry/UI
files when learners should change only their business functions.

Optional `runtime.application.decisionIds` displays a read-only **Your choice** label for
each submitted choice in the preview panel. Labels come from formal host records, never
an editable application configuration, and describe intent rather than verified behavior.
Unsubmitted choices and free-text decisions are not displayed. This also requires
`pbl-v3-decision-context@1`; old packages need no new fields or migration.

The header's **Open application** starts the saved code and opens the existing protected,
isolated preview gateway. Deployment must configure the preview origin, app origin,
backend origin and gateway key described in the sandbox README; no same-origin proxy
or provider credential is exposed to the iframe. Native and SDK transports retain their
existing provider requirements. App launch/inspection use study ownership, revision,
environment generation, release admission and managed workspace scopes. Generic sandbox
routes still cannot launch a managed project or mint its preview grants. Gateway grant
resolution rechecks the owned study, current environment and declared port, including
release/recovery; normal grant expiration and epoch revocation still apply. The
embedded application panel stays inside expanded and native-fullscreen workbenches.
In the workbench, the gateway's isolated shell observes trusted pointer/keyboard/wheel
input inside the app, coalescing it through the signed gateway to the existing study
activity clock. Activity requires a private shell capability in addition to the preview
cookie; application scripts cannot mint it using their cookie alone. Loading, observing,
authorization checks and silent viewing do not renew activity. The private capability is
scoped to the epoch-bound preview origin, so renewing a shared cookie in another tab
does not invalidate an active shell. While the embedded process-served page remains open
and visible, the authenticated workbench can refresh its short-lived cookie in place.
The host checks the same run, source version and environment before issuing a grant.
This refresh neither extends the provider lease nor records learner activity. A
collapsed, expired or replaced process page cannot resume through a late refresh.
Service-worker script requests remain blocked by
the gateway before proxying; apps cannot register a worker to intercept shell requests.
The new-tab fallback
authorizes and navigates directly to the application, preserving top-level behavior and
supporting applications that refuse framing. Standalone input cannot be observed by the
workbench without instrumenting the app; it does not renew study activity, and the normal
idle/expiration policy still applies. Reopen from the workbench after expiry. Course HTML
and response bodies are not rewritten.

Application processes are recorded sandbox commands, not detached daemons. They remain
writers until the supervisor confirms exit. Every launch advances the existing dirty/archive
fence, including retries of an unacknowledged launch, so a completed short-lived writer
cannot be hidden by an older upload. The fence keeps the time of the first dirty write, so
repeated relaunches cannot postpone the periodic backup, which runs beside a running
application. This does not invalidate teaching evidence or editor
revisions just because the learner opened their app. A study-locked sequence in the existing
launch receipt orders new runs independently of application-machine timestamps, including
after an upgrade from receipts without a sequence. Application processes remain in the
writer/lifecycle registry but are excluded from one-shot workbench execution polling. Source evidence and stage/idle checkpoints automatically
cancel and collect them; file/assessment operations cannot mistake a cancellation request
for a stopped writer. Idle maintenance stops them rather than granting another retention
interval. Restarting or recovering an in-memory app can clear its data. Reopen after an
edit/build/test/checkpoint; access tickets last up to fifteen minutes and can be renewed
without inventing a new learning prerequisite.

All roles receive the declared interface description and can use `inspect_application`
for a fixed read-only HTTP GET, command state and saved-source change observation. The
probe uses isolated Python imports, so workspace modules cannot execute during inspection.
Package validation and runtime dispatch both check the final UTF-8 command size after
quoting/encoding. The tool never starts/restarts the application, clicks business actions or sees the learner's
screen. It does not widen role file permissions. Runtime observations are untrusted learner
output, separate from builds, formal tests, understanding and accepted plan or code versions.
Reflection can invite learners to try their artifact after tests pass without adding an
eighth stage or a completion gate. No course-specific UI, answers or private media belong
in the platform repository.
