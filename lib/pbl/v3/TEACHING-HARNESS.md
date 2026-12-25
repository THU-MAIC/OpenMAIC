# PBL v3 teaching harness

This is the authoritative description of how a PBL v3 teaching step runs: who decides
what, what one model turn is, how a learner leaves a step, and how instructions reach
the model. The other documents in this directory link here instead of repeating it.

The harness follows one rule: **the host runs the flow, the model teaches.** The learner
moves through a project with buttons and forms that the host validates. A model never
reports progress, and nothing a model writes moves the learner to another step.

## Who owns what

| Party | Owns | Never does |
| --- | --- | --- |
| Host (`lib/server/pbl-v3`, `lib/pbl/v3/domain`) | Which step is current and which role speaks in it. Which tools a run gets. When a turn is complete. When the exit of a step is offered and whether a click on it is accepted. Every recorded fact: decisions, accepted plan and code versions, builds, test and quiz results, opened steps, project completion. The platform Skills. | Judge whether the learner understood. Read progress out of a reply. |
| Model, as one of four roles | The reply text. The contents of `PLAN.md` (planner) and of the source files (coder). What to draw on the whiteboard, what to point at, which replies to suggest. | Advance, approve, record or finish anything. |
| Course package | The project's content: role prompts, step data, per-step guidance, reference documents, starter files, tests and quiz. | Define the flow, name tools, describe the screen, or set a condition for leaving a step. |
| Learner | When to move on. Decisions, quiz answers, test runs and their own edits, each through its control. | — |

## Four stages per milestone

New studies use four durable positions. The learner meets the same mentor in the opening discussion and the recap, with separate planning and coding partners. The host retains four execution roles and their original sessions. The compact companion, floating conversation and docked conversation share the same overview, drafts and stage actions. Opening the workbench prepares the environment. The learner starts teaching explicitly after the overview.

| Stage | Role and opening | Learner control |
| --- | --- | --- |
| Learn and decide | Discussion explains the finished project, this milestone, the necessary concepts and the actual engineering decision. | Once the learner starts the project, they can submit the decision while the tutor is generating the opening, while its presentation is paused, or during a follow-up. The planning action appears once the opening has finished and every decision is saved. The learner can take it while the role is idle. |
| Plan | Planner writes the plan for the submitted decisions, then summarizes the saved file. | Ask, edit or approve the latest saved plan when entering implementation. |
| Implement and test | Coder implements the accepted plan and links the changes to files and decisions. A failed formal test leaves its result with the learner, who can edit the source, discuss it with the coder, or request a repair. | Run official tests, inspect failures and discuss fixes here. The learner initiates every retest. A passing result on the current source opens recap. |
| Recap and quiz | Mentor reviews the actual decisions, work and test results. | The quiz appears after the recap opening. Incorrect answers can be revised here. A full score delivers the mentor’s closing message. The learner can review the feedback and choose when to enter the next milestone. A final full score completes the project and offers the report. |

The host marks a newly created study with its journey. A stored study without this marker keeps the positions and transcripts of its original definition. Older source packages can supply the learning materials for a new four-stage study without changing the pinned archive. References to separate teaching, tests and quiz steps in the historical mechanics below apply to those earlier positions.

## A turn

### What starts one

Three learning commands start a run of the current role (`commandStudy` in
`lib/server/pbl-v3/runtime.ts`):

| Command | Sent when | What is queued |
| --- | --- | --- |
| `begin` | The learner enters a step whose role has not been bound to it yet (`needsOpening` in the learning view). The browser sends it automatically; for the first step of a project the learner presses the start button. | A `user_message` event marked `pblOpening: true`. Its text says that the learner has just entered the step and that this is a host event. It is not a learner message and is never shown or counted as one. Repeating a normal `begin` for a bound step returns `alreadyStarted`. When a four-stage opening was interrupted on the host, `begin` with `resumeOpening: true` resumes the unfinished opening. It reuses the interrupted turn when it is still the latest input, or queues an opening that continues from the saved work and subsequent discussion. |
| `chat` | The learner sends a message. Available when the step offers chat, including a question about an already-started four-stage opening before delivery. | The learner's text. A question replacing the current four-stage reply carries the observed role session and input token. The host validates them before retiring that attempt and accepting the new input in the same transaction. |
| `retry` | The learner retries a run that ended `failed` or `cancelled`. | Nothing new: the same session is queued again and answers the input it already has. |

During combined implementation and testing, the host saves the formal result for the learner.
When the learner chooses the repair action for a current failed version, the host queues
one input for the coder. Its `pblRepairEvaluationId` identifies the failed run. This receipt stays outside the learner transcript and participation counts.
Infrastructure failures keep the test retry available without asking the coder to edit source.

A role takes one input at a time. In a four-stage decision step, submitting a decision
saves the learner's choice independently of the discussion role's opening or follow-up
and leaves the learner in that step. Running formal tests, submitting the quiz and
changing steps wait until the host is idle. The local reading or audio position does
not change those permissions. An eligible action stays visible while waiting and requires
a fresh learner click once available. The accepted plan version, matching passing tests,
quiz score and environment requirements still apply to their respective stages.

### Its shape

1. The runner builds the run with `teachingRunnerConfig`
   (`lib/server/pbl-v3/runner-tools.ts`): the tools for this role and step, the system
   prompt, and the functions below.
2. The model works with content tools as needed: read and write files, build, look at the
   application, draw on the whiteboard, point at code or the page.
3. The model writes its reply as ordinary streamed text.
4. The run ends when the model stops. A successful `cue_user` call also ends it
   (`afterToolCall` in `lib/server/agent-runtime/runner.ts`): suggested replies are the
   last thing a tutor does in a turn. This holds when `cue_user` shares a tool batch with
   other calls, provided every call of that batch succeeded: a failed sibling leaves the
   turn open so the model can recover. A worker that takes the run over afterwards
   applies the same rule (`planResume` in `resume.ts`).

Every model request is assembled by `withTeachingRequest`: the conversation is narrowed
to the current step, and the facts that change between requests are appended as the
request tail (see [Where instructions come from](#where-instructions-come-from)).

For four-stage studies the request tail also gives the model a reading-length target
for the whole reply (`reply-length.ts`). An opening has room for all the points its
stage requires. More decisions and milestones give the project introduction more
space. An ordinary follow-up starts shorter and can expand to answer a detailed or
multipart question. A tool call or continuation leaves the same reply in progress.
Previously displayed prose counts toward its remaining space. The plan, source files
and tool results are outside this prose budget. The target guides generation and the
learner receives the full reply.

The reply to a host wake-up runs with thinking disabled so it starts at once, except in
the plan and code steps, where producing the artifact needs thought. Every other request
uses low thinking effort (`thinkingConfig`).

### When it is complete

A turn is complete when its input has a reply the learner can read: `replied` is true
when an assistant message after the latest input carries non-blank text
(`teachingTurn(...).spoke`), or when this run already delivered a reply before a
continuation (`historyWindow.deliveredReply`).

No tool marks a turn, a review or a step as done.

### Automatic continuations

When the model stops, the runner asks `continuation` what the run still owes its input.
It grants at most one extra model pass per run (`continueTeachingTurn`).

| Case | Condition | Instruction given to the model |
| --- | --- | --- |
| Saved work still needs an explanation | In a four-stage plan or implementation opening, or an explicitly requested implementation repair, a successful `write_file` or `manage_file` follows the last learner-facing text in this turn. | Summarize the saved change, link to the relevant file and connect it to the learner's decision. The earlier words have already been delivered. |
| Empty reply | The turn has no reply text. | `EMPTY_REPLY`: nothing was shown; reply to the latest input now in ordinary text. |
| Artifact not written | The run is the host wake-up of a plan or code step, the reply has text, the step is not opened yet, and the saved files were read and do not hold the step's work yet (`stageArtifactOnDisk`; rewriting what was already there changes nothing). Files that could not be read do not trigger it. | `ARTIFACT_NOT_WRITTEN`: the reply contains an explanation; do the work with the file tools now, then say in a sentence or two what was written and where. |

`prepareTeachingContinuation` gives the model the instruction through the request tail
only. It is never a learner message and is not stored in the conversation. Because the
runtime cannot continue from an assistant message, the reply that was already shown
leaves the request view; it stays in durable history and is quoted back to the model so
it is not said twice.

### Failure and retry

| Outcome | Session status | What the learner can do |
| --- | --- | --- |
| A reply exists and its facts are recorded | `succeeded` | Continue. |
| Still no reply after the continuation (`TEACHING_NO_REPLY`) | `failed` | Retry. The input is kept. |
| The reply exists but the host could not record the fact it established (`TEACHING_UNSETTLED`) | `failed` | Retry. The reply is already durable; the retry records the fact. |
| The opening of a plan or code step still saved no artifact after the continuation (`TEACHING_UNSETTLED`) | `failed` | Retry. The step remains unopened until the saved work and its summary are delivered. |
| Model or transport failure, context budget, content block | `failed` | See [execution lifecycle](../../server/pbl-v3/execution-lifecycle.md). |
| The learner pauses the current four-stage reply | Unchanged | Pause its reading position and sound in this workbench. Resume from that position in the same reply. Sending a new question can supersede the observed role input after the host validates the current stage and write permissions. |
| The host recorded a cancelled run | `cancelled` | In a paused four-stage opening, ask a question or continue the unfinished opening. The question does not mark the opening as delivered or approve any artifact. |

`learningRunFailure` (`lib/server/pbl-v3/conversation.ts`) shows `TEACHING_NO_REPLY` to
the learner as the `incomplete` failure ("no reply was generated") and
`TEACHING_UNSETTLED` as `unavailable` ("the reply could not finish"), because in the
second case a reply is on screen. A retry never creates a learner message, a decision,
an accepted version or a step transition.

## Tools

`teachingRunnerConfig` registers tools from the role, the step and the deployment. The
`tools` array of a role definition in a course package does not select tools.

| Tool | Registered when | What it does |
| --- | --- | --- |
| `set_response_language` | Always. | Remembers the learner's conversation language for all roles. Needs a real learner message as the latest input. |
| `read_opening_discussion` | The four-stage recap mentor. | Looks up attributed opening remarks from this milestone on demand. The [teaching context](TEACHING-CONTEXT.md) describes the scope and read budget. |
| `inspect_application` | The project declares an application and the study has an environment. | Read-only observation of the application's process, HTTP health and source changes. |
| `read_file` | An environment exists and the role is `planner` or `coder`, or the stage `reads` `plan` or `code`. | A complete result includes `hash`. Excerpts carry `partial: true` and, when editable, `editHash`. The planner can read only `PLAN.md`. |
| `list_files` | As `read_file`, except for the planner. | Lists the project's source paths. |
| `write_file` | An environment exists and the role is `planner` or `coder`. | Applies one exact edit or replaces a complete file. The planner writes `PLAN.md`. The coder writes source against the approved plan. Earlier standalone repair steps can additionally grant plan-edit permission. |
| `manage_file` | The role is `coder` and the project declares `sourceRoots`. | Creates, renames or deletes a source file. Never `PLAN.md`. |
| `run_build`, `collect_build` | The role is `coder` and the project has a build command. | Starts the trusted build and collects its result. |
| `wb_open`, `wb_close` | The whiteboard is enabled. | Brings the whiteboard into view or puts it away. |
| Whiteboard drawing tools (`wb_draw_*`, `wb_edit_code`, `wb_delete`, `wb_clear`, `wb_read`) | The whiteboard is enabled. | Draw on the board of the current step (`studyWhiteboard` in `whiteboard.ts`). |
| `point_at_code` | The whiteboard is enabled and the role has `read_file`. | Opens a file at a line range under a spotlight or laser while the role speaks. |
| `point_at_preview` | The whiteboard is enabled and a project application and environment are available. Four-stage discussion can point by label. Source readers other than the planner can point by selector. | Highlights a unique visible control or heading matching the discussion tutor’s label, or an element whose selector came from a file read this turn. The preview returns geometry only. |
| `cue_user` | Four-stage: learner-initiated follow-up with chat available. Seven-stage: whiteboard enabled and chat available. | Offers two to four optional chat replies. When a four-stage learner asks to choose a learning path or the tutor offers that choice, the tutor explains it and calls the tool to present the options. Direct answers and formal task controls remain separate. Ends the turn. |

"The whiteboard is enabled" means `OPENMAIC_PBL_V3_WHITEBOARD` is on
(`pblWhiteboardEnabled` in `whiteboard-config.ts`); all four roles teach at it. The
file, build and application tools also need the study to have an environment.
`write_file`, `manage_file` and `inspect_application` are refused while a build or test
result is pending. Every tool call rechecks that the study is still on the step the run
was started for and that the run still holds its lease.

Wait for the read result before writing in a separate model response. Use the latest
observation of that path in this run, including an initial complete plan or a write receipt.
An excerpt supersedes a previous full read. Choose exactly one form of `write_file`.

- Prefer `edit: {oldText, newText}` for a local change. Set `expectedHash` to the returned
  `editHash` for an excerpt or `hash` for a complete file. Nonempty `oldText` must occur
  exactly once within the visible text. A partial edit stays scoped to the updated excerpt.
- Supply `text` for a whole-file replacement. This requires a full `hash` as `expectedHash`.
  Read by path alone if needed. Protected excerpts are read-only.

Both forms use the same checks on the assembled file. The sandbox compares the entire
file under its write lock, including content outside the excerpt.

One learner reply can span several model requests. The tutor introduces an idea, draws its
related elements together, and explains the picture before introducing the next idea.
When replacing a page, the tutor keeps the previous diagram during the introduction and sets
`newPage: true` on the first new drawing. This single write archives the old page and
shows the new stroke at its receipt. If that stroke fails, the old page is still current.
Dependent writes in that model response are rejected until a page opener succeeds. The tutor can
inspect the saved board and retry the drawing with a fresh call ID.
A learner request to clear the board on its own uses `wb_clear` and takes effect immediately. Corrections to the same picture can be silent. The host validates each write and its receipt
identity. The request tail contains the saved board for subsequent work.

Each successful write has a stage-scoped sequence. The learning view supplies forward changes
for receipts in the current reply. The reader applies them as it reaches those receipts.
If a tab lacks an earlier frame or a change exceeds the inline payload budget, it can read
that specific canvas and its history pages from the same owner's study. Speech runs independently.

### Why there is no progression tool

A step is left by the learner's click, and a turn is complete when it has a reply. The
host observes both itself, so a model has nothing to report. A tool such as "complete
the step" or "register this question" would make progress depend on the model
remembering to call it, and the host would then need a recovery path for every way the
call can go wrong: missing, repeated, or made too early. With no such tool, a reply is
delivered whether or not anything else happens, and no wording of a reply can move the
learner.

## The host fact "opening delivered"

The host records delivery of a tutor-led opening for retry, the conversation and stage
controls. In the four-stage decision step, starting the project makes the decision
form available. An interrupted opening keeps the form and the saved decisions available. The
learner can ask a question and resume the opening. Each stage requires its own opening
delivery receipt before its exit is offered. The receipt describes the assistant’s reply
and does not require a learner reading acknowledgment.

- **Recorded by** `settle` in `runner-tools.ts`. The runner calls it when a run ends
  with a reply, before the session is reported `succeeded`, and also when it finds that
  an earlier worker stopped after the reply was already durable.
- **Conditions.** The step is tutor-led; the turn has a reply; the study is still on the
  step the run was started for and is not completed; the step is not opened yet. A plan
  or code step also requires that the saved files hold the step's work. When the opening
  turn of a plan or code step ends without it, `settle` fails the run instead of
  reporting it done; a later turn started by a learner message simply leaves the step
  unopened.
- **"The work exists" is read from the files.** `stageArtifactOnDisk`
  (`stage-artifact.ts`) compares the saved files with what the step started from: for a
  plan step, `PLAN.md` is not empty and is no longer the previous milestone's accepted
  plan or the starter file; for a code step, a source file exists and the files differ
  from those the plan was accepted with. It is the baseline `assertArtifactExit` uses,
  so a step is never opened on files its exit would refuse as unchanged. (A learner who
  later puts the file back is refused at the click, with that reason.) No record of who
  saved what is consulted: a file the learner saved counts like one the tutor wrote, a
  rewrite of what was already there changes nothing, and a restored workspace is judged
  by what it contains.
- **When it is read.** Once as the run is configured (`readArtifact` in
  `runner-tools.ts`; a plan step reuses the `PLAN.md` it has just read for the prompt).
  From then on the role's own changing writes are applied to that copy and the copy is
  judged again (`followArtifactWrite`), so the fact rises and falls with what is saved:
  a plan written and then emptied, or code put back as it was, is no work. The
  learner's editor is locked while a role works. `continuation` and the request tail's
  `exit.appearsWithThisReply` report this same value, and the instruction that asks for
  the work is withdrawn when the value turns true, so the model is never told the
  button will appear when the host will not show it. A learner who saves the file after
  a failed opening and retries gets the step opened with no model call and nothing
  overwritten; so does a retry or a takeover whose files already hold the work.
- **When the files cannot be read.** The value is then unknown, not "missing": nothing
  is promised in the tail and the tutor is not told to write. The files are read again
  when the run ends: by `continuation` before it decides what an opening turn still
  owes, and by `settle` whenever the value is not yet "saved". Still unreadable, the
  opening run fails with `TEACHING_UNSETTLED` and the read error in the server log (a
  learner-message turn just leaves the step unopened); a retry reads again. Files that
  exist but exceed what a snapshot may take (too many, one too large, one that is not
  text) count as saved: the step opens and its exit names the limit. A file the sandbox
  refuses to read does not: that also happens when the sandbox itself is in trouble.
- **Waiting and failure.** `settle` waits up to 30 seconds for the study lock
  (`SETTLE_WAIT_MS`). If it cannot record the fact, the run ends `failed` with
  `TEACHING_UNSETTLED`, also on the path where a worker finds the reply already
  durable. On both paths a cancellation that arrives while it runs ends the run
  `cancelled`, and a stopping worker, a lost lease or an incompatible release parks the
  run for the next worker instead of failing it.
- **Stored by** `markStageOpened` (`lib/pbl/v3/domain/orchestration/transition.ts`): the
  stage index is added to `state.collected[milestoneId].openedStages`, and a
  `{ type: 'stage.opened', milestoneId, stageIndex }` event is appended. The commit runs
  under the study lock and the run's lease.
- **Read by** `stageOpened`. The discussion step uses this receipt together with the
  submitted decisions. Plan and implementation use it together with the saved work.
  Recap uses it to reveal the quiz. Earlier journeys retain their original tutor-led
  exit checks.
- **Cleared** for a step when `completeCurrentStage` enters it (`enterUnopened`). When
  restoring an environment moves progress back (`recoveredProgress` in
  `environment.ts`), the marks of the landing step and every later one are dropped.
  When the learner stays at an open plan or code step but the restored files no longer
  hold its work, that step's mark is dropped too. In both cases the role sessions' step
  keys are reset, so the step is opened again by its tutor, who owes the work again.

In a four-stage journey the host entry turn records the opening. A failed entry can
be retried in place. Only an opening turn can mark the step open.
Earlier studies retain their original rule allowing a later turn to record the opening.

## Leaving a step

For the first three transitions the server offers `next` in the view's actions.
The named action remains available while the delivered reply is being read aloud.
A fully correct intermediate quiz unlocks the next milestone’s entry. A final full score completes the project. Earlier studies retain
the original narration timing and separate assessment steps shown in the table below.

Before the step-specific checks, `commandStudy` refuses `next` when the project is
completed, the progress revision is stale (`PROGRESS_CHANGED`), a role run is queued or
running, the environment is not ready, a build or test is still pending, or `next` is
not among the step's actions.

| Step | Facts the host checks at the click | What the click records |
| --- | --- | --- |
| Teaching | The step is opened. | `teaching.completed`, then the step transition (`completeTutorStage`). |
| Decision | Every decision of the milestone has a submission. | The step transition. Decisions themselves are recorded by the form (`decide`). |
| Plan | A fresh file snapshot passes `assertArtifactExit`: `PLAN.md` is not empty, differs from its baseline, and in incremental mode keeps the earlier accepted chapters and adds a section. | The accepted plan version (`artifact.recorded` with its text), `artifact.review.completed` when the stage sets `reviewRequired`, a full snapshot as `artifact` evidence, a checkpoint, then the step transition. |
| Code | A fresh file snapshot passes `assertArtifactExit`: source exists, `PLAN.md` is the accepted plan, the files changed since the plan was accepted, and where the stage sets `compileBeforeReview` a successful build of exactly these files is recorded. | The accepted code version (`artifact.recorded` with the changed paths), `artifact.review.completed` when `reviewRequired`, a full snapshot as `artifact` evidence, a checkpoint, then the step transition. |
| Tests | A passing run is recorded and it tested the files that are on disk now. | The step transition. |
| Quiz | The quiz is passed. | The step transition. |
| Recap | The step is opened. | `recap.completed`, a checkpoint, then the transition into the next milestone. In the last milestone the click completes the project: the final file snapshot is saved as `artifact` evidence with `artifactKind: 'final'`, the state becomes `completed`, and the report becomes available. |

For a plan or code step the click is the acceptance: the host records exactly the
version that is saved at that moment. Nothing checked here comes from a model or from a
chat message.

The refusals below are HTTP 409 responses with a reason code that the browser
translates (`sandboxErrorMessage` in `lib/sandbox/error-message.ts`):

| Reason | Step | Meaning | Message key |
| --- | --- | --- | --- |
| `PBL_EXIT_ARTIFACT_UNCHANGED` | Plan | `PLAN.md` is empty, or is still the previous milestone's accepted plan or the starter file. | `pblV3.exit.artifactUnchanged` |
| `PBL_EXIT_ARTIFACT_UNCHANGED` | Code | There is no source file yet, or the files are the same as when the plan was accepted. | `pblV3.exit.artifactUnchanged` |
| `PBL_EXIT_PLAN_CHANGED` | Code | `PLAN.md` no longer matches the accepted plan. | `pblV3.exit.planChanged` |
| `PBL_EXIT_BUILD_REQUIRED` | Code | The required build has not passed for the current files. | `pblV3.exit.buildRequired` |
| `PBL_PLAN_EARLIER_CHANGED` | Plan | In incremental mode the earlier accepted plan was changed, or nothing was added after it. Saving `PLAN.md` is refused the same way. | `pblV3.exit.planEarlierChanged` |
| `PBL_EXIT_TESTS_STALE` | Tests | The files changed after the passing run. | `pblV3.exit.testsStale` |
| `PROGRESS_CHANGED` | Any | The view the learner clicked in is out of date. | `sandbox.errors.progressChanged` |

The remaining refusals return a fixed message without a reason code, because the
workbench does not offer the click in those states: a pending build or test, a running
role, or an action that is not available in the step.

## Where instructions come from

### The system prompt

`buildTeachingPrompt` (`lib/server/pbl-v3/teaching-prompt.ts`) assembles the system
prompt in three layers. It is rendered once when a run starts, from the facts at that
moment, and is not recomputed between the model requests of that run.

| Layer | Contents, in order | Varies with |
| --- | --- | --- |
| 1. Platform | The `pbl-tutor` Skill. `communicationRules` (reply language, exact interface labels, file links). `productHelpRules` (what the workbench can do and how to direct the learner to it). `HOST_STATE_TAIL_RULES` (how to read the host block at the end of a request). With the whiteboard enabled: the short board instructions in `pblWhiteboardLayout`, including how to obtain the layout and teaching guide. | The whiteboard switch only. |
| 2. Course | The package's role prompt, `definition.agents[role].systemPrompt`, with the step data placed at `{{seed}}` (appended when the template has no placeholder), followed by `definition.agents.commonRules`. | Project, role and step. |
| 3. Step | The platform Skill for this step, then the package's guidance for this step. | Step. |

The step data in the course layer is one JSON object. It carries the static product
guide (`productContext`), the interface and reply language (`communication`), the
package's bound documents for this step (`referenceMaterials`), the artifacts the stage
`reads` (`contract`, `decisions`, `decisions.chosen`, `plan`, `code`), the position
within the milestone (`stageEntry`, `learningRoadmap`, `milestone`, `goal`), and the
fields of the step itself:

| Step | Step-specific data |
| --- | --- |
| Teaching, recap | `instruction` (the stage's `say`) and `teaching` (the milestone's teaching points). In the first step of the first milestone, `stageEntry.introduction` is `definition.intro.say`. |
| Plan, code | `planUpdateMode` and `compileBeforeReview`. |
| Tests, quiz | `assessmentContext`: the checker, a pending run, the recorded test and quiz results. |
| Recap | `recordedEvidence`: the recorded test and quiz results of the milestone. |
| Repair | `testFeedback`, `publicDiagnostics` and `remediation`; recovery instructions when no reliable verdict was obtained. |

At request time `currentTeachingContext` (`teaching-context.ts`) keeps only the current
step's messages as the live conversation. What the same role session said in earlier
steps follows the system prompt as quoted reference data. In the plan step the starting
text of `PLAN.md` is delivered as a `read_file` record (`preloadInitialPlan` in
`plan-tool-context.ts`); while that record is in the request, the prompt refers to it
instead of repeating the text.

### The request tail

The system prompt is a snapshot. Facts that can change during a run travel in the
request tail, and the tail overrides the snapshot. Each model request ends with a host
block (`withTeachingRequest`) that holds:

- which step the run serves and what started it: `host_step_entry` or `learner_message`;
- `productContext.current` (`teachingProductContext` in `product-context.ts`): the
  learner's available actions, whether chat is supported, which controls are usable,
  editing permissions, environment and application observations, recorded results, the
  files observed in this turn and the registered tools;
- `current.exit`: the next-step button's exact label, whether it is showing, and either
  what a click does or what it is waiting for. In a tutor-led step that is not opened
  yet, `appearsWithThisReply` says the button appears as this reply lands, so the reply
  may already name it. A plan or code step carries it only once its file is saved,
  because without one the host opens nothing. This is how a role can point to the
  button truthfully without controlling it;
- the submitted decisions, in steps that show them, as quoted learner data;
- the current test and quiz results, in the test, quiz and recap steps;
- the current whiteboard, when it is enabled;
- a continuation instruction and the reply already delivered, in a continuation pass.

### Platform Skills

The platform's Skills are Markdown files, `skills/pbl/<name>/SKILL.md`, loaded by
`baseSkill` (`lib/server/pbl-v3/base-skills.ts`). The front matter is dropped and the
body is placed in the system prompt. A server process reads each file once, on first
use.

The tutor and step Skills are supplied at the start of every run, including a host wake-up,
learner message or retry. A role preparing an illustration requests the detailed board guide
with `wb_read({includeGuide: true})`. Its tool result is available on the next model request.

| Skill | Layer | Step | Role | In the prompt when |
| --- | --- | --- | --- | --- |
| `pbl-tutor` | Platform | every step | every role | always |
| `pbl-explanation` | Board read tool result | every step | every role | the role requests the guide before drawing |
| `pbl-teach` | Step | 1 teaching | `discussion` | the stage is `mentor_say` with `agent: 'discussion'` |
| `pbl-decide` | Step | 2 decision | `discussion` | the stage is `dialogue` |
| `pbl-plan` | Step | 3 plan | `planner` | the stage is `produce` with `writes: 'plan'` |
| `pbl-code` | Step | 4 code | `coder` | the stage is `produce` with `writes: 'code'` |
| `pbl-check` | Step | 5 tests, 6 quiz | `mentor` | the stage is `check` and no repair is recorded |
| `pbl-repair` | Step | 5 tests | `coder` | the stage is the test step and `collected.remediation` is set, that is, after a failed or unreliable run |
| `pbl-recap` | Step | 7 recap | `mentor` | the stage is `mentor_say` with `agent: 'mentor'` |

`stepSkill` makes this choice. The combined decision also receives `pbl-project-opening`; a coder repairing a failed result receives the repair Skill alongside its implementation guidance.

### Course guidance

A package binds guidance to a step in the `teaching` array of `project.json`:

```json
{
  "stage": "first-milestone:0",
  "role": "discussion",
  "entrypoint": "skills/first/SKILL.md",
  "sections": [{ "name": "A-teach.md", "path": "skills/first/A-teach.md" }],
  "documents": ["docs/first.md"]
}
```

`packagedStageSkill` (`project-package.ts`) resolves the binding for the current stage
key and role into a `StageGuide`:

- `documents` become `referenceMaterials` in the course layer.
- The `entrypoint` file, then each section in the authored order, become the step
  layer's course guidance. The whole guidance of the step is given at once, after the
  platform Skill for that step, between two fixed lines. The opening line tells the
  model that the course author wrote the text for the tutor and not for the learner,
  that it should be taught in its order and in the tutor's own words, and that where it
  describes a screen layout, a tool to call or a way to finish the step, the platform
  rules apply instead.

Steps with their own role (teaching, decision, plan, code, recap) must have a binding.
A test or quiz step may have one binding, for the role that speaks there: `mentor` for
the assessment introduction or, in a test step, `coder` for repair after a failed run.
Without one, the step runs on the platform Skill alone.
Built-in sample projects, which ship no package, take their step guidance from
`stageSkill` (`skills.ts`, `teaching-sections.ts`).

## Writing guidance for a course package

Guidance says what to teach. The platform decides how a step runs.

- **Write content.** The goal of the milestone, the concepts it needs, examples from
  this project, common mistakes, the trade-offs behind each decision, what a good plan
  for this milestone covers, what to look at in the implementation.
- **Order it.** The entrypoint is general guidance for the step; sections follow in the
  order they should be taught. All of it reaches the model together, so a section
  cannot be held back until an earlier one is finished. Do not write guidance that
  depends on being revealed later.
- **Do not write flow.** No "then move to the next step", no "wait for the learner to
  confirm before continuing", no "ask N questions before going on".
- **Do not name tools.** The platform registers them and describes them to the model.
- **Do not describe the screen.** No panel positions, drawers, button locations or
  avatar modes. The platform supplies the exact labels of the current interface.
- **Do not write a completion condition.** No "done when the learner can explain X".
  The learner leaves a step with its button, the host checks facts when they do, and
  whether they understood is not a gate. If a point matters, say why it matters and how
  to explain it, not that the learner must prove it.
- **Keep private material private.** Guidance and the reference documents bound to a
  step are placed in the prompt of a role that talks to the learner, and anything a tool
  returns is visible to the learner in its expandable card. Answer keys and private
  tests do not belong in either.

Package format, validation and limits are in
[PROJECT-PACKAGES.md](PROJECT-PACKAGES.md).

## History recorded under the earlier protocol

In an earlier protocol a tutor's reply was registered through a tool and published as a
`pbl_learner_handoff` event. Nothing writes those any more, but conversations and
reports recorded that way must still read correctly.

- `reviewQuestions` (`lib/server/pbl-v3/review-question.ts`) recovers what the tutor
  said from `pbl_learner_handoff` events and from the successful results of the tools
  `request_skill_review`, `respond_to_learner` and `request_learner_help`.
- `projectConversation` (`lib/server/pbl-v3/conversation.ts`) and `learningView` show
  those replies in the conversation and keep tool cards for the earlier tool names.
  `lib/server/pbl-v3/report.ts` includes them as assistant messages in report evidence.
- `handoffEchoes` and `deduplicateHandoffs` (`lib/pbl/v3/conversation.ts`) drop the
  duplicate where an old reply was both streamed and registered.
- The `guided` and `completion` columns of `pbl_v3_roles` are still in the table
  definition (`lib/persistence/pbl-studies.ts`). Nothing reads or writes them.

## Code map

| Concern | File |
| --- | --- |
| Run configuration, tools, turn verdicts, `settle`, request assembly, continuation | `lib/server/pbl-v3/runner-tools.ts` |
| Runner integration: continuation loop, `cue_user` termination, final verdict | `lib/server/agent-runtime/runner.ts` |
| System prompt layers and the live request tail | `lib/server/pbl-v3/teaching-prompt.ts` |
| Product guide, current actions and the exit description | `lib/server/pbl-v3/product-context.ts` |
| Platform Skill loading and step selection | `lib/server/pbl-v3/base-skills.ts`, `skills/pbl/` |
| Course guidance resolution | `lib/server/pbl-v3/project-package.ts` |
| Built-in sample guidance | `lib/server/pbl-v3/skills.ts`, `lib/server/pbl-v3/teaching-sections.ts` |
| Commands: `begin`, `chat`, `retry`, `next` | `lib/server/pbl-v3/runtime.ts` |
| Exit facts for plan and code steps | `lib/server/pbl-v3/stage-exit.ts` |
| Whether the saved files hold a plan or code step's work | `lib/server/pbl-v3/stage-artifact.ts` |
| State machine: opened steps, allowed actions, transitions | `lib/pbl/v3/domain/orchestration/transition.ts` |
| Step history window and continuation tail | `lib/server/pbl-v3/teaching-context.ts` |
| Reading history of the earlier protocol | `lib/server/pbl-v3/review-question.ts`, `lib/pbl/v3/conversation.ts` |
