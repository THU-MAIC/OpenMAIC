# Teaching context and model windows

## Boundaries

Learning may continue for any number of turns and tool calls. Each physical model
request must fit its selected model's window. UI pagination, sandbox idleness,
preview grants and report analysis are separate concerns. This policy applies to
PBL v3 teaching; it does not change v2 or other Agent workloads.

Discussion, Planner and Coder each have a session per milestone; Mentor has a
project-level session. Summaries stay inside that existing role session. Handoffs
continue through decisions, contracts, PLAN, code and formal assessment evidence,
without sharing the roles' full chats.

In a four-stage study the opening and recap present the same mentor. During recap,
`read_opening_discussion` can retrieve excerpts from the opening role's original
events for the current owner, study and milestone. It defaults to the earliest
learner messages. The mentor can search a literal phrase across the discussion,
request its own words separately, or continue from a returned sequence cursor.
Each worker attempt allows three lookups, each returning at most four excerpts of
320 characters with the milestone, speaker, source session and event sequence. A retry can read
again. Missing sessions and unmatched queries yield an empty result.

The excerpts are untrusted historical speech. Formal decisions, tested code and
quiz results retain their own sources. A project-level mentor may have earlier
recaps in its history or summaries. Opening remarks attributed to the current
milestone must be checked against its original discussion.

What a turn is and how the system prompt is layered are described in
[Teaching harness](TEACHING-HARNESS.md). This document covers how a request is
fitted into the model's window.

## Step history window

A role session can serve several steps. `currentTeachingContext`
(`lib/server/pbl-v3/teaching-context.ts`) gives each step its own live conversation:

- `TeachingHistoryWindow.studentTurns` is the number of inputs the role has received
  in the current step, counting the host's step-entry wake-up (`feedback_seq` in
  `pbl_v3_roles`). Messages from that many user frames back are the live
  conversation.
- The earlier text of that role session — learner messages and replies, without
  tool results — follows the system prompt as quoted, untrusted reference data.
- A continuation pass adds its request-only instruction and the reply already
  delivered in this run to the request tail (`continuationInstruction`,
  `deliveredReply`). Neither becomes a learner frame or a stored message.

## Request construction

1. Load the existing complete entry tree and run the normal delivery/resume and
   orphan-tool reconciliation. Do not derive delivery cursors from summaries.
2. Refresh owner/worker/stage authority, current file/version observations, the
   learner's available actions and the state of the next-step button, declared
   visible decisions and current assessment results from the host (`liveContext` in
   `runner-tools.ts`). Do not widen artifact access.
3. Compose current instructions/material, a quoted historical summary, and recent
   complete interactions. Always retain the latest actual learner message and
   every subsequent assistant/tool group verbatim. They are the active execution,
   not historical memory. If that group cannot fit, fail before making summary
   calls; never erase a just-read result and ask the model to read it again.
   Use `PBL_CONTEXT_ACTIVE_TURN_CAPACITY` only when fixed material leaves a
   positive history allowance, the latest real learner input itself fits, and
   subsequent tool activity overflows it. Automatic entry without real learner
   input retains generic `PBL_CONTEXT_CAPACITY` guidance. Ignore legacy checkpoints that
   covered any part of the still-active turn. Once the learner sends a new input,
   earlier completed groups can become historical context.
4. Reserve output space and ten percent headroom when preparing input. When the
   connector declares an output window, bound the per-request allowance by that
   window and one quarter of the context. Without output metadata, the 8,192-token
   fallback is only an internal input reservation: omit `max_tokens` on normal
   teaching requests rather than imposing an invented reply ceiling. The provider's
   actual output behavior still applies. The route context override precedes the
   catalogue and 128,000 fallback; operator metadata must match the real route.
   When the slot declares a fallback, teaching uses the smaller context and output
   capacities of the two targets for input preparation, normal replies and summary
   calls. This avoids passing a primary-only allowance or oversized input to a
   smaller backup. Unknown output capacity on either target omits the wire
   allowance for both normal teaching and compaction. Non-teaching Agent requests
   retain their existing primary metadata and fallback behavior.
5. When needed, summarize older history in bounded chunks through the same
   authorized connector, with thinking disabled and an internal summary target
   of at most 4,096 tokens. Only confirmed provider output metadata allows that
   target to become a wire limit (also clamped to the shared model allowance).
   With unknown capacity, request a concise summary without sending an invented
   `max_tokens`; input-space reservations and returned-summary validation still
   apply.
   Include full textual tool results and their identities, not the SDK generic
   serializer's 2,000-character prefixes. Exclude old speculative thinking from
   summary input; raw thinking and tools remain available in saved records.
   Construct and measure the exact summary request (policy, previous summary,
   escaped source and output reservation) before sending it through the existing
   connector. Reduce source chunks until they fit, without a fixed 8K deduction or
   a total chunk-count limit. Never persist empty, failed or token-truncated summaries.
6. Recheck authority after asynchronous preparation. If current facts changed,
   rebuild with the fresh facts before sending. A further change fails safely
   for retry; no tool or learner mutation is replayed.

The input estimator conservatively charges serialized UTF-8 bytes as tokens,
including system text, tools and messages. This is a safety estimate, not exact
tokenization or reported usage. Operator route configuration must match the real
model/gateway. Capacity errors identify oversized current material or input;
transient summary failures have separate learner guidance. Neither sends an
oversized original request as a fallback. Provider token truncation retains the
existing incomplete-output/tool-call recovery behavior; it never proves success.

For `PBL_CONTEXT_ACTIVE_TURN_CAPACITY`, ask the learner to send a short new message
restating their current question or the help they need. A new real input makes
the preceding tool activity eligible for historical compaction. Retrying the
same response reuses its actual input and cannot free that active-turn space.
This is continuation in the current step: it accepts nothing and moves nothing.
Formal decisions and all original records remain intact. Fixed material, an oversized latest
input, insufficient summary space and other capacity failures retain generic
`PBL_CONTEXT_CAPACITY`; old persisted errors continue to use that guidance.

## Incremental derived checkpoints

Append `pbl.teaching-context.v1` custom entries on the existing ordered, leased
session write chain. Store only a summary, its covered message count and source
prefix hash. Restore only a matching prefix on the active branch, then summarize
newly covered messages with the previous summary. A changed branch, incompatible
summary size or mismatched prefix rebuilds from original records.

The existing Session custom-entry mechanism is intentional: unlike a native
compaction entry, it does not inject a synthetic user message into `buildContext`
or change the per-step input count that windows the history, resume classification
and delivery cursors.
There is no new table, queue, shared memory service or schema migration.

Summaries are untrusted derived reference data. They cannot grant file
permissions, accept a plan or code version, or complete anything. Current host
records and artifact/version checks remain authoritative. Current files must be reread
before editing or claiming their behavior. Report evidence, history and recovery
retain the original messages and events.
Free-form summaries are lossy model output: use them for historical context,
ask for clarification when uncertain, and never substitute them for current
decisions, formal outcomes or accepted versions.

Checkpoint writes share the source-message chain and lease fence. Cancellation,
lease loss, stage/environment changes and persistence failures stop the current
request; stale workers cannot publish new history. An interrupted command is
reconciled using its existing ID, never rerun to manufacture missing evidence.

## Verification and operation

Record projection estimates, budget, coverage, summary calls and checkpoint reuse
without logging prompts, tool payloads or learner prose. Existing connector usage
records remain the source of actual model usage. There is no global elapsed-time
or tool-count cap: existing upstream-silence and execution-stall watchdogs still
apply, with actual upstream/tool progress rather than browser heartbeats.

Cover short requests, long single steps, milestone transitions, role isolation,
large tool-result tails, output truncation, durable checkpoint reuse after worker
restart, cancellation/lease loss, current-version changes, capacity errors and
summary failures. Local/mock/PG evidence does not establish hosted real-model
long-session acceptance; verify the deployment route separately.

Deployment must verify the context window of **both** configured slot targets.
The 128K value for a target with missing metadata is an estimate, not discovery
of its real capacity; pin an appropriate slot context window before using a
smaller uncatalogued route. Summary calls publish a checkpoint only after all
chunks succeed. Interrupted preparation may therefore repeat completed summary
work. A truncated/oversized summary fails safely rather than publishing incomplete
memory; automatic retry with a different compression target, partial-chunk
checkpoints and low-water-mark tuning remain performance follow-ups.
