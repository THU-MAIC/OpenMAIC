# Self-contained PBL v3 project packages

This feature targets `integration/shared-sandbox` and extends its shared
sandbox/workbench (#1964) and guided-learning flow (#1963). Package resolution,
teaching resources, and registered evaluation profiles use that branch's existing
PBL v3 runner and state machine.

## Archive and compatibility

Ordinary and PBL v1/v2 archives remain `formatVersion: 1`. Runnable PBL v3 exports
use `formatVersion: 2`, requiring `requiredCapabilities: ["pbl-v3-projects@1"]`.
Readers reject unsupported versions/capabilities before writing anything. Older
installations need a reader supporting this capability.

```text
course.maic.zip
├── manifest.json
├── media/...
└── pbl/<content-sha256>/
    ├── project.json
    ├── skeleton/PLAN.md
    ├── skeleton/src/...
    ├── skills/<stage>/SKILL.md
    ├── skills/<stage>/A-teach.md
    ├── docs/...
    ├── tests/...
    └── rubric/...                 # when referenced
```

`manifest.pblProjects` deduplicates projects by content. Each entry contains
`id`, `version`, `checksum`, `root`, `entrypoint: "project.json"`, and a `files`
index mapping relative paths to `{size, sha256}`. Sizes count UTF-8 bytes;
checksums are lowercase hexadecimal SHA-256. The project checksum hashes
canonical JSON of `{id, version, entrypoint, files}`: recursively sorted object
keys, preserved array order, no whitespace. Roots equal `pbl/<checksum>`.

Scenes bind via `projectV3: {id, version, packageId: <checksum>}`. Local asset IDs
never travel in archives. Export reads pinned course templates, including their
Skills/materials and evaluation resources, never learner source changes,
conversations, progress or checkpoints. Standalone HTML exports only briefings
and omits private project resources.

## Generating and editing a coding project

The Workbench agent can create a runnable project from the conversation
and course materials or change one part of an existing project. Reading
`stage-dsl/references/coding-project.md` enables the [project tools](../../server/agent-runtime/project-tools.ts)
on the next step. A resumed branch uses its successful read receipt.
Classic and automatic generation keep their existing project modes.
Ordinary pages need no sandbox, build or additional confirmation.

The agent edits a [versioned source](../../server/pbl-v3/generation/source.ts).
An owner can save an incomplete draft. Only a complete, verified revision can
produce a new immutable installation. The runtime package format stays the same.

The host supplies `formatVersion: 1` for the private author source. This
version is independent of the runtime descriptor. The [authoring guide](../../../skills/agent-runtime/stage-dsl/references/coding-project.md)
lists the exact part values accepted by `write_project`.

| Part | Author fields | Use |
| --- | --- | --- |
| Design | `profile`, optional `model: true`, `outcome`, `behaviors[{id, learnerTask, preview, acceptance, cases}]` | Cases contain a public label and private stdin/stdout. Keep them fixed during repairs. |
| Lesson | `title`, `intro`, `concepts`, `milestones[{id, behaviorIds, contract, decisions, guidance, quiz}]` | Each decision has an ID, prompt and tradeoff. A rationale, plan, learner files, checks and reflection address the linked behavior. |
| Application | `starter`, `application{entry,frontendPath,port,healthPath}` | Supply all initial files including a running stub, protected server and self-contained HTML. |
| Assessment | `checks[{behaviorId, references, negative, failsCase, check}]` | Each reference specifies an ID, method and learner files to replace. The counterexample must fail a specific one-based case by output mismatch. |
| Preview | `checks[{behaviorId, method, path, body?, expected, actions, visible}]` | Use public demo inputs. The final click must cause the declared request. Check the response and visible result. |

The current compiler accepts exactly one behavior, milestone, open implementation
decision, assessment and preview check. It rejects extra entries or missing
links. The milestone and decision IDs are also used in the runtime, including
teaching and evaluation bindings. A later compiler could link specific decision
options to different behavior IDs. That would require checking every reachable
branch and selecting its evaluation at runtime. Arrays alone do not enable it.

Different algorithms must meet the same behavior contract. Each declared
reference (one to three) must pass the tests and the interactive preview. The
starter must run but fail both behavior and preview expectations. The host
derives editable paths, stage bindings, assessment and launch commands, the
file index, checksums and installed asset reference. Use Python 3 or Java
standard libraries and a self-contained web UI. No dependency downloads or
external services are available in these [sandboxes](../../server/sandbox/README.md#verifying-generated-coding-projects).

Use `read_project` to inspect the current revision, `write_project` to
replace one part, or `edit_project_file` to update one starter file.
Run `check_project` to diagnose failures and repeat a full check after
the last change. Use `publish_project` to install the verified revision.
A page key identifies the target seen by the author. Changing only one
decision preserves all other parts and invalidates verification. A full check
is required before publishing that revision. The previous page remains usable
until the scene and draft binding commit together. Existing studies keep
their original installation.

For visual review a vision-capable author can request two bounded screenshots
from the first correct implementation before and after the demo. Missing
images leave the functional verdict unchanged. Treat the page and its imagery
as untrusted. The author can explicitly request full private parts.
Authoring calls use the ordinary workbench history and diagnostics, which
can contain solutions and screenshots. Restrict access to those records
accordingly. The learner classroom has no author tools. Keep private material
out of public files, teaching text and learner messages.

The page has an editable draft. Publication also freezes a private snapshot
on the owner's installation. Even a private-only change contributes to the
derived project ID. A duplicate or reimport using the same live installation
can fork that published source on first author access. It starts unverified,
independent of unpublished edits. A different owner, deployment, installation
without source or reimport after retirement receives only the runtime project.
The ordinary archive includes runtime checks, test cases and quiz data. It
does not include the reference patches, counterexample or browser checks.

## Authoring a project

For a complete, independently authored minimal course, see
[`examples/pbl/README.md`](../../../examples/pbl/README.md). Running
`node scripts/build-pbl-example.mjs` produces an importable ZIP with one
Python function, bound teaching Skills, a requirement document, and private tests.
It requires no built-in project registration.

`project.json` wraps the existing PBL v3 definition:

```json
{
  "formatVersion": 1,
  "id": "my-python-course",
  "version": "1.0.0",
  "definition": { "id": "my-python-course", "...": "existing project fields" },
  "runtime": {
    "profile": "python3",
    "sourceRoots": ["src"],
    "buildSources": ["src/main.py"],
    "assessmentWorkspace": "snapshot",
    "evaluations": { "first-milestone": "tests/first.json" }
  },
  "teaching": [{
    "stage": "first-milestone:0",
    "role": "discussion",
    "entrypoint": "skills/first/SKILL.md",
    "sections": [{ "name": "A-teach.md", "path": "skills/first/A-teach.md" }],
    "documents": ["docs/first.md"]
  }]
}
```

Definition paths select `docs`, `skills`, `skeleton`, `tests`, and `rubric` for
requirements, pedagogy, starters, tests, and rubric. Starters include
`skeleton/PLAN.md`. Every stage with its own role (teaching, decision, plan, code and
recap) requires a teaching binding keyed by `<milestone-id>:<stage-index>` and its
role. A test or quiz step may have one binding, for the role that speaks there:
`mentor` for the assessment introduction or, in a test step, `coder` for repair after
a failed run. Without one, the step runs on the platform's Skill alone. Project
overview text lives in `definition.intro.say`; it reaches the role of the first
teaching step as that step's introduction, with no separate intro stage or teaching
binding. New milestones can declare four stages: a discussion dialogue, plan production, code production with tests, and mentor recap with quiz. Bind the four roles at indexes 0–3. Keep evaluator resources and answer keys private. New studies of previously installed seven-stage packages combine the original role-scoped materials; installed archive bytes are retained.

A binding's `entrypoint` is the general guidance of the step and its `sections` are
the parts to teach. Section names follow `A-teach.md` style and are unique within a
binding; the array order, not the name, is the order the model receives them in. When
a run starts, the whole guidance of the step is placed in the role's system prompt
after the platform's Skill for that step: the entrypoint once, then every section.
No tool fetches guidance and nothing is disclosed section by section. Only documents
bound to that role/stage enter the prompt, as reference materials. Role prompt
templates can place the step data with `{{seed}}`; when omitted, the runtime appends
it so course materials and stage state still reach the agent. A role definition's
`tools` array does not select tools: the platform registers them from the role and
the step. Course guidance never enters the
global/user general-purpose Skill catalog or grants tools or future-stage access.

Guidance says what to teach. How a step runs and how the learner leaves it belong to
the platform, so guidance must not name tools, describe the screen, give flow
instructions or set a completion condition. The rules are in
[Writing guidance for a course package](TEACHING-HARNESS.md#writing-guidance-for-a-course-package),
and [Where instructions come from](TEACHING-HARNESS.md#where-instructions-come-from)
shows where each part of a package lands in the prompt.

Built-in Java/Python samples are converted through this same contract during
export. Their virtual requirements/pedagogy paths become `docs`/`skills`. A
receiving installation needs no static registration. Re-export preserves stored
resource bytes instead of reconstructing them from a later built-in definition.

## Narration voices

Each role in `project.json` (`definition.agents.mentor`, `discussion`, `planner`,
and `coder`) can have its own optional `voiceConfig`. Add it alongside the
role's existing prompt, tools, and Skill paths. For example, merge this field
into the planner's definition.

```json
{
  "voiceConfig": {
    "providerId": "openai-tts",
    "modelId": "tts-1",
    "voiceId": "onyx"
  }
}
```

Set `providerId` and `voiceId` for each binding. Add `modelId` when the voice
requires a specific model. Roles may share a voice. The workbench uses the
platform narrator when a binding is absent or incompatible with the active TTS
service, model, or configured voice catalogue. In a four-stage study, the
opening discussion and the recap share the mentor binding. If the package
omits it, both use the discussion binding. An unavailable selected voice follows
the usual platform fallback. Planning and coding retain their own bindings.
Earlier seven-step studies continue to resolve all four roles independently.
Provider credentials and endpoints belong to the host. After changing the source
descriptor, rebuild the package so its manifest and scene references point to the
new checksum. Existing studies keep their pinned project revision.

## Optional Hero presentation

A v3 definition can include optional public display copy:

```json
"presentation": {
  "hero": {
    "description": "Build and verify a small application with teaching assistants.",
    "finishedWork": "An application that keeps tasks and lets you mark them done.",
    "gains": ["Explain a behavior rule", "Check an implementation against tests"],
    "instructorName": "Project mentor"
  }
}
```

`description` is required only when `hero` is present. Optional `finishedWork`
describes the complete project artifact in the workbench overview, independently
of each milestone’s result. When omitted, that block is hidden; the last
milestone’s result is never substituted for the whole project. `gains` and
`instructorName` may be omitted to retain their existing fallback values. The
actual project title, milestone count and decision count always come from the
project definition. Copy is plain public text, never trusted HTML, teaching
instructions, hidden answers or grading criteria.

For a four-stage project, write a concrete project objective in `definition.intro.say`
and an observable final result in `presentation.hero.finishedWork`. Write a concise
`goal` and `teaching.targetOutcome` or public `deliverables` for each milestone.
The public `shareResult.description` can also describe a milestone's result.
The opening uses the authored milestone order and the learner's actual position.
It draws on the current milestone's `teaching.concepts`, contract, decision IDs and
bound course Skill for the lesson. During author review, read the first reply for
the project and for a later milestone. Check the project objective and finished
work, the count and one observable result per milestone, the current concepts, and
each offered decision. If a reader cannot tell what a milestone produces, fill
in its public outcome or deliverables. A milestone with no decisions should
describe the task without directing the learner to a form.

Export adds `pbl-v3-presentation@1` only for packages using this metadata; import
requires the capability before any upload. New readers accept old v3 packages
without this field and preserve their existing Hero fallback. PBL v1/v2 archives
and Hero behavior do not change. Future generation can populate this same
optional data; there is no activity ID, deployment override or generation switch
in this contract. Metadata participates in the normal immutable project checksum;
changing it does not silently rewrite an existing study's pinned package.

## Decision response forms

Decision definitions may set `responseType: "text"` and `options: []` for an
open-ended response. Omitting `responseType` keeps existing option buttons.
Text forms ignore any retained options and preserve the literal response; choice
definitions must provide at least one option; empty choice definitions are rejected before publication.
`requiresRationale: true` adds a required explanation field to either format;
choice forms then use an explicit Submit decision button. The server validates
nonempty responses, required rationales and option membership. Saving a response
records a learner proposal; it does not certify its engineering correctness.
Teaching materials remain responsible for reviewing reasoning and explaining gaps.

In `project.json`, `decisionPrompt` gives the question for the whole decision.
Use `responseLabel` to name the answer text area for `responseType: "text"`.
Use `rationaleLabel` to name the explanation text area for either format when
`requiresRationale` is true. The following excerpt shows these fields in a
`definition.decisions[]` entry for a reading list.

```json
{
  "decisionPrompt": "How should the reading list handle duplicate titles?",
  "responseType": "text",
  "options": [],
  "requiresRationale": true,
  "responseLabel": "Rule for duplicate titles",
  "rationaleLabel": "Why this rule suits your readers"
}
```

Each label accepts up to 80 UTF-16 code units after trimming. An omitted,
blank or invalid label falls back to the interface translation for that field.
Existing packages keep their translated labels. Older readers that
support the decision format ignore the optional labels. To update a published
course, release a new project version and reference it in the classroom.
Existing studies keep their pinned version.

Each submitted response and rationale is limited to 64,000 UTF-16 code units,
matching chat input. The command boundary rejects oversized fields before any
study activity, command receipt or decision event is written; direct domain
transitions enforce the same limit. Forms use the shared rule and HTML `maxlength`,
and retain oversized restored drafts for editing instead of silently truncating
them. Existing stored responses remain readable without rewriting history. The
combined JSON-encoded strings must also fit 192,000 UTF-8 bytes, leaving room for
command metadata beneath the HTTP route's separate 256,000-byte cap. This includes
JSON escaping and Unicode encoding; the form displays an error and preserves the
draft when either limit is exceeded.
NUL and unpaired UTF-16 surrogates are rejected before writes because PostgreSQL
JSONB cannot store them. The form preserves such drafts for correction; valid
Unicode and literal escape sequences are accepted without rewriting learner text.

Responses and rationales remain together in study state, versioned decision events,
role artifact projections, production summaries and report evidence. Report
decision-change totals count revisions to either the response or its rationale,
including rationale-only edits. Unsubmitted form drafts use the existing
study-scoped browser draft store and never replay a
command automatically. A successful submission or explicit retry clears only its
matching draft, preserving later edits. Dialogue Agents receive the current
milestone's submitted responses and rationales in both their initial prompt and
live context as quoted, untrusted learner data; other stages retain their declared
artifact access. Text responses
remain literal in summaries and reports even if an authored option has a matching
ID. Existing course packages and saved decisions remain valid;
no database migration or new model/provider is required. Archives using either
new response format declare `pbl-v3-decision-responses@1` alongside
`pbl-v3-projects@1`, so older readers reject them before importing an unusable
form. Export adds this requirement automatically.

Reports retain separate bounded excerpts of a decision's literal answer and
rationale instead of dropping valid events above the generic 32 KiB JSON guard.
Long learner chat receives bounded text excerpts as well. Clipping is explicit and
does not rewrite durable records. Formal decisions receive presentation space
before generated artifacts, and analysis sampling prioritizes learner input over
generated records while keeping chronological citations and existing budgets.
Only retained literal learner text can support a learner quote; authored prompts,
option labels and Agent prose cannot masquerade as learner-authored evidence.
Raw tool output remains excluded from report analysis.
Each retained decision revision receives an equal excerpt allowance before any
revision spends the evidence budget; that budget includes literal quote-provenance
fields and separately retained authored context as well as display text. Question
and selected-option excerpts have independent space in the model input, so a long
question cannot consume the selected option's allowance. Older saved reports fall
back to their existing combined context. All quote fields require learner-only
text visible in the actual model input, including journey/next findings; unquoted
journey/next facts may still cite Agent actions/results. Omitted source IDs and
clipped-away quotes cannot substantiate findings. Validation uses only the bounded
learner segments, even if a clipped-away phrase is also visible in course context.
Quotes must match literally, including whitespace. Excerpts preserve surrogate pairs.

The quoted learner-decision block is bounded to 64 KiB in both initial role prompts
and live dialogue updates. Normal proposals remain verbatim. Oversized cumulative
input becomes an explicitly incomplete, Unicode-safe excerpt; the Agent must ask
for concise clarification before relying on missing behavior, rather than guess.
Saved responses, revisions and step exits are unchanged. This bounds
one model-input component, not total teaching time, conversation or tool use.

## Quiz feedback

Questions retain their private `answer` index and correct-answer `explain`.
Optional `optionFeedback` contains one public misconception hint per option;
`retryHint` is a general retry hint for older attempts without recorded choices.
Hints should explain the selected misconception without naming another option
or supplying the correct answer. The server returns only the hint for the last
submitted wrong choice; a correct answer receives `explain`. Keys and unselected
feedback are never included in the learner question response. Older packages
remain usable with a generic localized retry hint when no authored hint exists.
New attempts persist the learner's submitted `answers`; old attempts remain valid.
Changing an unsubmitted choice does not regrade it or reveal another explanation.

Report generation acknowledges its durable claim before executing analysis with
Next.js `after`. The browser polls saved state with token-free GET requests;
closing the page or the HTTP connection cannot cancel an accepted background
analysis. The bounded report budget, owner scope, attempt fence and stale-claim
retry remain in force, without introducing a new queue. Empty/non-JSON gateway
responses keep the saved facts visible and offer a localized retry rather than
exposing JSON parsing exceptions. Process loss can leave a stale claim, which
becomes explicitly retryable through the existing expiry rule.

## Runtime profiles and private resources

Generated self-contained projects set `runtime.offline: true`. This requires the
provider to disable Internet access on creation and restoration of the learner
sandbox as well as during author verification. Omission retains the deployment
default for existing packages. A package cannot request Internet access.

An AI-enabled product declares `runtime.model: true` instead of `offline`. The
compiler adds a protected Python client and a Java adapter for Java projects.
The [application contract](../../../skills/agent-runtime/stage-dsl/references/project-model.md)
separates deterministic code assessment from an explicit request for feedback
on the current result. Verification uses a local test endpoint inside the
offline sandbox. It compares the question to the entered values or choices,
and the result to the primary response and visible output. A denied request
must allow a manual retry with identical data. The model must receive that
same payload and its unpredictable answer must appear in Preview. The check runs without an external model. The [learner template](../../server/sandbox/README.md#in-app-models)
must provide an authorized proxy at runtime. Archives contain neither tokens
nor provider settings.

Version 1 registers `python3` and `java`. The platform generates builds from
`buildSources` (Python AST checks or `javac`). A build also includes newly created,
authorized same-language source files under the declared source roots, while
preserving the authored entrypoints. It never scans private test resources or
automatically adds unrelated original files. Evaluation retries reuse the exact
command frozen with their source snapshot. Packages cannot supply arbitrary
build shell commands. Evaluation JSON uses the existing adapter:
`{prepare?, cases: [{id, argv, stdout, stdin?}]}`. Python permits `python3`; Java
permits `java`, `javac` and `python3`. Case IDs must be unique. The parent checks
exit status and stdout, normalizing CRLF and CR to LF on both expected and actual
output while preserving all other whitespace, and records the existing evaluation receipts.

Formal Java evaluation compiles learner-created `.java` dependencies under the
declared source roots too. An unfinished or broken scratch source there can block
compilation; fix or remove it before rerunning evaluation. It is not silently skipped.
Source arguments are matched using canonical relative paths without rewriting the
authored command. Appended learner filenames remain literal, including `{build}`
and `{resources}` text; authored template arguments keep their existing expansion.
Literal-argument positions are host-derived execution metadata, not package fields.
Python AST checks consume source bytes so valid BOM/encoding declarations follow
Python's own decoding rules, without executing the program.

The runtime template declares the assessment resource contract once in
`runtime.assessmentWorkspace`. Use `snapshot` when each evaluation can run on a
verified copy of the permitted source files, with its own current directory,
`{build}` output and private test resources. A test that needs a local server
can bind an available ephemeral port. A running application can keep serving
requests while these assessments run and while the host checks their receipts.
The runner shares the sandbox's network and other OS resources. A fixed shared
port, writable external data, a fixed build directory or application-owned files
outside the snapshot require `exclusive`. That mode uses the original workspace
and quiesces the managed application before dispatch. The choice applies to
both process-served pages and fixed HTML. It belongs to the runtime template
that supplies the assessment commands.

Classroom manifests containing the field require `pbl-v3-assessment-workspace@1`.
On import, existing version-one archives without the field retain their original
execution contract. The older fixed-HTML capability supplied snapshot assessments,
and the other legacy runners used the exclusive workspace. Already dispatched
assessments keep their original command and mode through retries and collection.
Read-only version checks may preserve a healthy application in either mode.

### Optional submission

With the same saved code and fixed assessment inputs, can the learner change
what a check should judge? If so, a four-stage project using the snapshot
workspace can declare one additional submission for the milestone. It can
represent, for example, annotations, a saved circuit layout or a sequence of
completed steps. The project defines the content. Only include assessable
facts under the learner's control. Random variation in an external service
should never determine the grade.

Put `submissionFile` on each case that consumes that same submission:

```json
{
  "id": "card",
  "submissionFile": "card.json",
  "argv": ["python3", "{resources}/tests/check_card.py"],
  "stdout": "valid\n"
}
```

- Give each dependent case a `publicTestFeedback` entry on the milestone, e.g. "Export
  your card for Ada in the application, then run the tests again." Explain
  the action in the application and lesson too. Classroom archives with this
  declaration require `pbl-v3-submission-file@1`.
- Have the project atomically publish a completed UTF-8 JSON file
  (up to 1 MiB) at the workspace root, outside the starter and source roots.
  Keep the bytes stable between submissions. Include the relevant inputs and
  a stable attempt ID if separate completed attempts can have identical values.
  Never use a clock, page view or polling request to mark a new submission.
- The runner verifies the content digest before running any checks and supplies
  the result on this case's standard input. Other cases retain their inputs and
  order. Do not declare a static `stdin` on this case. Missing or invalid JSON
  gives empty input and cannot pass. The check must verify the actual content
  against the current task and configuration, including rejecting stale results.
  It must not fetch mutable application state or trust a reported pass flag.
- If every failed assertion depends on this submission, a change since the last
  test enables another full test on the same code after the workspace refreshes.
  The learner initiates the test. A changed result alone never grants a pass
  or reopens a pass. The current authoring compiler only generates fixed-input
  checks. It does not infer additional submissions from acceptance prose.

Tests, answer keys and rubric files stay outside the learner workspace. The
evaluation runner stages `tests/` and `rubric/` in its temporary directory; argv
can name `{resources}/tests/check.py` and `{resources}/rubric/...`. `{build}`
selects temporary compiled output. Referenced evaluator/rubric/answer-key files
must exist. The registered assessment capability is `exit-code`; there is no
model-based rubric grading in this version. A test script can consume private
rubric or answer-key files. Parent and child share the sandbox identity, so this
remains the existing learning-feedback mechanism.

Import only validates/stores data. It does not start a sandbox or execute code.
Running courses needs deployment-authorized models and an enabled shared sandbox
image with Python 3 (also used by the assessment parent), plus a JDK for Java.
Packages install no toolchains, providers or credentials. Maven/Surefire, external
services and embedded course stages are unsupported in package version 1.

## Persistence, permissions and lifecycle

Validated templates use the existing AssetStore and its configured PostgreSQL
or object storage backend. `pbl_project_installations` records their identities
and hashes; saved scene references become `{id, version, assetId, checksum}`.
The classroom write checks installation, asset ownership and content identity on
the same transaction that publishes scene references. Failures cannot publish
incomplete classrooms. Generic asset replace/delete refuses templates with
`ASSET_IMMUTABLE` (HTTP 409), and general media reads do not expose them to other
authors.

Resolution requires a live classroom owned by the caller and a matching pinned
resource. Identical live or pending imports deduplicate within one owner, including
retries before publication. Pending retries renew the publication TTL. Reimporting
a released template allocates a new pending entry through the normal quota checks,
so collection of the previous entry cannot interrupt publication. Different owners
get separate entries. Different content claiming the same ID/version gets a
separate checksum and never replaces a
previous course. Transfer between authors uses export/import. Learning instances
pin the full reference; changing a scene's content does not silently migrate
its existing learning journey. Existing study reads use that saved pin rather
than requiring the original scene to retain it. Reopening by classroom/scene
normally returns the existing journey and its saved pin before admitting a new project.
For a Workbench author editing their own generated page, reopening follows the
published package. A verified edit keeps the same study, workspace and running
sandbox. Normal idle release and recovery still apply. Unpublished drafts and
repeated publication of identical content leave learning progress intact.

- The gateway reloads the standalone frontend independently of the files on
  disk. Frontend changes, browser probes and private proofs do not invalidate
  accepted work. A reload may reset transient state inside the preview.
- A changed grading script or test case invalidates existing verdicts and
  dependent reflection. The learner returns to implementation for a fresh
  test. A learner who has not tested yet stays at their current step.
- A change to the task or lesson requires a new decision and subsequent
  confirmations. Existing work remains on disk. Earlier state and reports
  are archived with the package that produced them.
- Replacing the runtime, the milestone identity, the file contract or starter
  files outside the standalone frontend requires a separate project once
  learning has started. An incompatible edit leaves the original page intact.


Study creation retains the template
in the same transaction as the study pin. These references survive scene edits,
scene removal and full classroom saves; the owning classroom must remain live and
owner checks still apply. For imported projects, use a new scene for a new journey.
The upgrade migration
backfills existing study pins during persistence bootstrap, before the startup
collector can reclaim their templates. It restores pins while template bytes still exist; already
collected bytes require re-import or restore.

Every reload resolves durable bytes without an extraction directory or a
process-local catalog. New workspaces seed missing starter files; existing source
and restored checkpoints retain the existing recovery behavior. The DSL counts
project assets as document references. Same-owner classroom copies add references;
scene/classroom deletion withdraws only their references. Collection preserves
resources referenced by valid classrooms, including retained study pins. Deleting
or retiring the owning classroom withdraws its study references as well. Failed/unpublished import allocations
expire through the existing pending TTL and collector, with installation index
rows deleted alongside assets. Back up the database/registry and configured byte
store together. Restore missing bytes or re-import the archive after a partial
restore reports unavailable resources.

Version 1 supports UTF-8 text resources only: at most 256 PBL scenes, 16 projects,
512 files and 8 MiB per classroom; 512 KiB per file. Export applies the same
aggregate limits as import, counting each content checksum once. The export
response also serializes shared bundles once and maps scene references to them.
Teaching prompts and plan-derived teaching context have no
application-defined token/character budget. Package file-count, archive-size and
path validation remain in force independently of teaching generation.
Conversation history has a separate teaching context window
([Teaching context and model windows](TEACHING-CONTEXT.md)); learner replies remain
there in full.
Executable test support files total at most 24 KiB; evaluation descriptors, rubric
files and declared answer keys stay host-side and are never staged in the sandbox;
starter source snapshots fit the runtime's 256-file / 1 MiB limit;
each evaluation payload is at most 48 KiB. Generated build/evaluation commands must
also fit their transport budget including encoded support resources and the runner
itself. Ordinary commands have a 32 KiB UTF-8 limit. A verified snapshot assessment
can use the host-managed file transport up to 1 MiB. Import validates the applicable bound.
Unsafe paths, symlinks, extra files,
invalid UTF-8, missing references, checksum/size failures and unsupported profiles
produce errors before publication. No external resource URLs are downloaded.
Owner storage quota refusals retain HTTP 507 / `ASSET_QUOTA_EXCEEDED` through the
browser importer so a valid archive receives the storage-full message.
Correct the archive and retry. If later media/course writes fail, installed
templates remain pending until retry or expiry.

## Verification and live acceptance

```sh
pnpm exec vitest run tests/pbl/v3/project-package.test.ts tests/pbl/v3/project-persistence.test.ts
PBL_PACKAGE_TOOLCHAINS=1 pnpm exec vitest run tests/pbl/v3/project-package.test.ts
PG_CONTRACT_URL=postgres://... pnpm exec vitest run tests/pbl/v3/runtime.pg.test.ts
```

Toolchain checks require `python3`, `java` and `javac` on PATH. The PostgreSQL
suite preserves the integration branch's runtime regression cases and adds
imported Java/Python two-milestone journeys through production teaching tools,
builds and private evaluations. It asserts packaged Skill/material consumption,
pinned resource reload, and no static catalog lookups for imported journeys.
The on-disk persistence fixture closes/reopens its database,
transfers an unregistered course, and checks isolation, immutable assets,
retries, conflicts, copying, deletion and actual collection. Archive fixtures
cover re-export and corrupt input.

These fixtures use controlled model replies and a local sandbox provider. They
are not acceptance against real models/cloud sandboxes. Live acceptance still
requires importing each sample on an installation without its static registration,
completing both milestones with real model/provider configuration, restarting
the application, recovering a checkpoint, and transferring the re-export to a
second clean installation.

Expected stdout belongs only in each case descriptor. Observation scripts should print
the implementation's actual result, without comparing against embedded answers. The
host compares the returned actual-stdout digest to the expected value. See the authored
`future-self-lite` example for this pattern. Do not make a support script read a rubric
file or evaluation descriptor from `{resources}`: those files are intentionally absent.

New installations/imports also validate authoring consistency: choice decisions need options,
quiz answer indexes must exist, and optional feedback must align with the options. Reading or
exporting an already installed package does not reapply newly introduced authoring checks.
Both paths retain package integrity, resource limits, runtime policies and owner scope; the
pre-existing server quiz-answer range check remains in place. Reimporting an exported package
is a new admission and must pass the current authoring checks.
