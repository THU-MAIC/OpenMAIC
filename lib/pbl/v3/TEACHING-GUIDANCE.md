# Product-aware teaching and assistance

The shared teaching runner combines three existing layers: role-scoped course
materials, authoritative orchestration state, and registered tools. Product help
uses those same layers; it does not add another teaching step, shared role memory,
requirements panel, or general-purpose support Agent.

How a turn runs, how a step is left and how the prompt is layered are described in
[Teaching harness](TEACHING-HARNESS.md). This document covers what a role knows about
the product, how it helps, and what course content must provide.

## Where the instructions live

| Responsibility | Source |
| --- | --- |
| Shared product facts, role responsibilities and answer boundaries | [product-context.ts](../../server/pbl-v3/product-context.ts) |
| Prompt layers, assessment/repair context and per-request live state | [teaching-prompt.ts](../../server/pbl-v3/teaching-prompt.ts) |
| Platform Skills: how a tutor speaks, how each step runs, whiteboard teaching | [skills/pbl/](../../../skills/pbl), loaded by [base-skills.ts](../../server/pbl-v3/base-skills.ts) |
| Step guidance for the built-in samples | [skills.ts](../../server/pbl-v3/skills.ts), [teaching-sections.ts](../../server/pbl-v3/teaching-sections.ts) |
| Bound course guidance/documents and source permissions | [project-package.ts](../../server/pbl-v3/project-package.ts) |
| Tools, observations, turn completion and the "opening delivered" fact | [runner-tools.ts](../../server/pbl-v3/runner-tools.ts) |
| Exit checks for the plan and code steps | [stage-exit.ts](../../server/pbl-v3/stage-exit.ts) |
| Reading replies recorded under the earlier protocol | [review-question.ts](../../server/pbl-v3/review-question.ts) |

`learner-actions.ts`, `edit-access.ts` and `presentation.ts` supply the existing
transition gates, editing policy, task-drawer availability and disabled workbench
features to both the learner view and Agent guidance. These projections do not
grant authority. The host still enforces permissions, versions and step exits.

The product guide is included once in the system prompt, with localized labels and
minimal control locations. Before each model request, the runner rereads persisted
study/evaluation, completion and environment state, enforcing stage/environment and
worker-lease fences. Only changing facts are appended as live context: task
contents, available actions and learner chat support, the next-step button's label
and whether it is showing (`current.exit`), stage editing permissions, pending
evaluation, recorded environment readiness, registered tools and files actually
observed in this turn. A file list is marked complete only after a successful list operation, and loses
that completeness claim if an external study revision changes. File paths and
contents remain observations from past tools, not a live filesystem or screen feed;
the Agent must reread before claiming current contents or writing by hash. Changes
while a model request is generating are only observed at the next request boundary.
The Agent cannot see pane visibility, selected tabs, viewport or neighboring
classroom scenes. It must describe named controls conditionally, rather than
claiming to see the learner's screen. Environment readiness is a recorded
observation, not a fresh provider inspection on every model request.

## How a turn is handled

- Every reply is ordinary text. A question, a request for help and an answer to the
  tutor's question are handled the same way: the role replies. The host does not
  classify what the learner wrote, and no message holds or advances a step.
- In the four-stage journey the overview introduces the project before the learner
  starts. The opening mentor uses the authored introduction and milestone data to
  explain the finished work, connect an example to the decisions and invite the
  learner to act or discuss. The teaching guidance is in `pbl-project-opening`
  and `pbl-decide`. Earlier journeys with a separate teaching step use `pbl-teach`.
- When the learner enters a step, the host wakes the role and it opens the step in
  one turn, as the platform Skill for that step describes. In the plan and code
  steps the opening has to write the artifact; a host continuation asks for it when
  the reply came without one. The first walkthrough uses an available file pointer
  to show a verified passage in the saved plan or implementation. The teaching
  opening uses the board for concepts best explained visually. Recap chooses a
  drawing or a pointer when the evidence calls for one. These are platform Skill
  instructions; course authors supply the concepts, choices and examples.
- The learner moves on with the next-step button. A role points to it by its exact
  label while `current.exit.showing` is true, or when
  `current.exit.appearsWithThisReply` says it appears as the reply lands; otherwise it
  says what the button is waiting for. Whether the button is offered never depends on what a role says
  or asks.
- In the combined implementation and testing step, a failed formal test leaves its
  result with the learner. They can inspect it, edit the code, discuss it with the
  coder or request a repair. The learner initiates each formal retest. In the combined
  recap and quiz, the mentor discusses the recorded work before inviting the learner
  to take the quiz. Quiz help stays within public learning material. Formal decisions
  and quiz answers go through their respective controls. Earlier journeys keep their
  separate assessment steps and recorded repair flow.
- Where chat is supported, project-related conceptual questions can go beyond the
  current step guidance. Unrelated requests are redirected briefly. Missing/ambiguous
  UI information calls for an explicit uncertainty statement and necessary
  clarification, not an invented button, tool result or staff notification.

## Requirements, contracts and assertions

An authored contract describes required behavior and interfaces. Explain relevant
parts as the learner's task, observable outcomes and constraints. Do not imply the
learner wrote that authoring material or must edit it. A technical term can be
introduced with an explanation when it helps the task.

Evaluation assertions check behavior. Private tests, expected outputs, answer keys
and rubric preferences remain evaluator/author inputs, not student-editable files
or a shortcut to a pass. Public examples and ordinary programming assertions may
be discussed when relevant. A build pass, a test pass, an accepted plan or code
version, an autosaved file and project completion are distinct records.
Understanding is not a record.

Tool and thinking cards keep their existing expandable presentation, so anything a
tool returns is learner-visible. Course guidance and reference documents are placed
in the role's prompt, and the role may explain them; a document being absent from
the IDE does not make it secret. Do not place private answers in guidance,
documents or tool payloads, or require a tool card as a substitute for a
requirements panel.

## UI verification

The Chromium fixture holds the chat POST response while checking immediate local
feedback. These are actual component screenshots with mocked teaching commands,
not a live course or a comparison against a historical build. The mocked
conversation in them includes a tool card of the earlier protocol; the send
feedback they show is current.

| Before sending | Immediately after sending, before HTTP acknowledgement |
| --- | --- |
| ![Draft before sending](screenshots/before-send.png) | ![Learner bubble before Agent wait](screenshots/after-send.png) |

If a send fails while the learner has typed a newer draft, both texts are restored
visibly in the composer before another send can replace the pending record. An
explicit retry of the original command leaves the newer draft in place; a late
acknowledgement removes only untouched recovered text. Recovery never replays a
request automatically.

## FS content PR checklist

These are course-specific follow-ups, not requirements to redesign the shared host:

1. **Course structure and starts.** Supply the independent introductory course and
   four FS project courses. Give each its own Hero metadata and final PBL scene.
   The introductory course explains the activity, programming basics and learning
   format, with an unrelated minimal practice project. The four FS courses cover
   layering/interfaces, session state/concurrency, persistence, and simplified
   fault tolerance/resource budgets. Put the relevant prerequisites in preceding
   scenes, sized for learners who may have no programming experience.
   Each project must start from its authored starter snapshot; later projects use
   the preceding projects' correct baseline, regardless of a learner's other
   attempts. New studies use the four-stage journey described in TEACHING-HARNESS.md.
   Release order must not become a prerequisite requiring learners to complete
   earlier projects first. Keep project identity and completion records distinct
   for participation tracking; promotion/rewards are outside this teaching change.
2. **Student-facing requirements.** For every milestone, write a concrete outcome,
   visible behavior, required interfaces and necessary constraints. Decide which
   explanations belong in preceding scenes, the opening, or an intentionally
   visible source/document. Agent reference documents are not automatically IDE
   files. Do not invent a contract/assertion drawer or ask learners to edit tests.
3. **Every bound guidance file and reference.** Inspect entrypoints, all sections,
   role prompts, stage instructions, reference documents and starter comments.
   Guidance carries content only. Delete tool names, UI locations, terminal/preview
   commands, manual setup/checkpoint instructions, flow instructions (waiting for
   a confirmation, moving to the next step) and completion conditions; the rules
   are in [Writing guidance for a course package](TEACHING-HARNESS.md#writing-guidance-for-a-course-package).
   Remove duplicate openings/questions. Course instructions must not contradict the
   platform Skills or the shared product policy.
4. **Role scope and evidence.** Bind the appropriate material to each stage/role.
   Keep discussion neutral about choices, Planner focused on PLAN.md, Coder on
   permitted source, and Mentor on recorded assessment/reflection evidence. Check
   reading permissions, source roots and cumulative PLAN update modes. Do not
   bridge private role conversations.
5. **Assertions and teaching causality.** Derive checks from observable requirements,
   accept legitimate alternative implementations/wording, and ensure relevant
   decisions have real implementation consequences. Test claims such as interrupted
   writes and process restart with those actual conditions. Include negative cases
   and public failure categories that let learners understand what to repair,
   without exposing expected answers. Check the business UI displays intended
   fallback responses rather than silently dropping them.
6. **Runtime and fixtures.** Pin the chosen project's JDK, dependencies, source tree,
   entrypoints and deterministic fixtures; verify the prepared template actually
   supplies them. Exercise builds, formal tests and repair through the public
   host path. Distinguish learner implementation failures from dependencies,
   fixtures and provider failures. Do not add guessed platform workarounds to
   guidance.
7. **Materials and package audit.** Keep private evaluation descriptors, expected
   outputs and answer/rubric files out of source staging, role seeds, step guidance
   and expandable tool payloads. Verify exported/imported packages and role bindings. Check
   the complete authored model input against the selected model's actual capacity
   during real FS integration; do not add arbitrary teaching reply/tool/time limits.
8. **Acceptance conversations.** Where chat is supported, test all roles for absent controls, hidden
   panes, editing locks, save problems, early report requests, requirement/test
   mismatch, deep relevant questions, unrelated questions, and a learner who wants
   to move on at once.
   Verify ordinary test/quiz steps remain controls-only and reject chat; do not
   author a task requiring learners to send messages there. Run each course from
   Hero to final report, including test failures, repair, refused exits (plan not
   written, plan changed during coding, missing build), re-entry and returning from
   the report. Confirm that no reply restarts the lesson or advances learning, and
   that the next-step button alone does. Coordinate live provider
   lifecycle acceptance separately with its owner; this PR changes no reclamation
   policy.

Static policy and deterministic tool tests cannot prove every natural-language
reply or every future course. Keep representative real-model conversation checks
alongside complete course acceptance and revise any contradictory course material
at its source.

### Beta feedback: language, acceptance and editor state

All roles receive the interface locale on the queued input. A real learner turn can
establish a conversational language or an explicit preference through
`set_response_language`. Later roles inherit the preference. They have separate
conversations. When the returning mentor needs to cite something said in the opening,
it can look up the original exchange for that milestone. Explicit preferences survive
short acknowledgements, automatic stage openings and later role changes. Interface controls use their actual localized
labels even when the conversation uses another language. Authored questions remain
course content; private answers are never exposed for translation.

A learner accepts a plan or code version with the next-step button. Nothing said in
chat accepts a version, and the model does not assess acceptance: at the click the
host reads the saved files, checks them (`assertArtifactExit`) and records exactly
that version.

Learner prose explains choices and results rather than internal section labels,
decision IDs, hashes or build revisions. Full tool and thinking cards remain
expandable. Public option labels/summaries accompany chosen IDs in downstream role
context, preserving the selected technique as well as its observable output.

The editor displays a persistent read-only reason separately from save status.
Testing, assistant work, release, recovery and inactive environments remain distinct.
Real workbench input still triggers the existing automatic preparation; the banner
also offers explicit restoration. Existing drafts are retained; new typing should
wait until recovery completes. These notices do not buffer or replay keystrokes.

Updated built-in samples have new versions and three quiz questions per milestone.
Existing references retain their previous authored content and quiz attempts. Course
package changes likewise require a new package version and a fresh learner copy
when the author wants a clean acceptance run.

A reply is delivered once, as the assistant's own streamed text. Conversations
recorded under the earlier protocol, where a reply was registered through a tool,
are still shown once per reply; see
[History recorded under the earlier protocol](TEACHING-HARNESS.md#history-recorded-under-the-earlier-protocol).
