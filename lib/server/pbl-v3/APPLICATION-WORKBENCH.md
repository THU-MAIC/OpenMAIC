# Application workbench integration

The optional application panel sits between the IDE and learning assistant. Narrow workbenches stack the panels. Opening the panel immediately shows startup progress. Collapsing hides and makes it inert without stopping its managed process or reloading its iframe. Fullscreen remains owned by the existing OpenMAIC classroom host; no new portal or runtime is introduced.

## Running and presenting a project

A declared application runs in the learner's sandbox. The workbench embeds the isolated preview gateway and sends commands to the existing application endpoint. The gateway serves either the program's own HTTP document or an optional protected HTML file from the pinned package. Business requests from either page reach the sandbox service. Both document types use the same process lifecycle.

- The server publishes `applicationRuntime` with the workbench. Its source sequence changes on committed workspace operations that can affect the application. It also reports the current supervised run, command state, launch admission and conflicting resources. Before cancelling a live process, the sandbox signals the stop on its existing lock connection. The first durable terminal command result also wakes the stream. A slower observation from before the notification cannot publish an obsolete frame. The snapshot is scoped to the study, environment and epoch. Older clients and hosts can still use the teaching revision for compatibility.
- A source signal asks the host to compare the saved files with the running application's fingerprint. Editing an unsaved buffer, reading code, changing a teaching step and playing narration leave the healthy document alone. Opening is idempotent: it reuses a current process, or starts the saved version when necessary. The learner's Restart control explicitly requests a replacement. The study and sandbox locks fence admission, while slow provider dispatch and HTTP observation run after releasing the study lock.
- Assessment execution follows the runner's resource contract. Snapshot tests use a fingerprint-verified copy and can run alongside an existing application. Tests that need the live workspace use exclusive access. The host retains the execution mode and version in the assessment receipt. File writes and strictly exclusive operations can still stop the program. The browser and the teaching assistant use the same fixed HTTP and source-hash probe. It runs under the caller’s workspace permission and leaves command slots and input available. An ordinary read-only version confirmation can also keep the application running. Reports read previously accepted evidence.
- The browser pauses input for an observed stop, replacement or resource conflict and waits for a verified service and its current document. A health response establishes that the endpoint responds. Correct business results are still checked by the project's tests. The workspace can keep drafts and focus on an unchanged document. A fresh document or process has its own client or server memory.
- A process-served page receives a fresh document after a run change. A fixed HTML page can declare `<meta name="openmaic-preview-reconnect" content="refresh">` when it handles `openmaic-preview-refresh` from the gateway shell by reading state from the new service. The shell reports this capability with the document's readiness. Otherwise the workbench reloads the fixed page on a run change. Reconnection never repeats an unconfirmed form submission.
- The panel respects explicit collapse and retries interrupted launches only under their original binding. Environment replacement discards obsolete tickets and pending responses. An open, visible fixed document can exchange a new owner-authorized grant in place. A ready process-served page can do so while it is available for interaction and its run and saved sources still match. The exchange keeps the existing iframe and leaves the provider lease and learner activity clock unchanged. A new tab uses fixed expiry. Reopening a released environment requires an explicit restore.
- The first-entry callback requires the current running service and loaded document. A guide or report can temporarily cover the preview without changing that readiness. Reading a completed project's report allocates no environment, and its source stays read-only.

Pausing evacuates focus only when it belongs to the embedded preview, including
its nested application frame. It never restores stale focus or moves focus away
from an editor/chat control. Production iframe URLs opt into owned-shell input
control with `openmaic-input=1`. The shell starts paused and accepts enable/disable
only from a trusted message with the exact parent window and configured app origin.
It makes the actual application document root inert, preserving its prior inert
value on resume; ordinary autofocus cannot re-enter a paused or collapsed input.
Initial nested documents stay hidden until readiness applies that input state.
Control messages never count as activity. Unsent debounced activity is dropped
on pause. Fixed pages opt into workbench renewal with `openmaic-renew=owner`.
Their activity still updates the study clock but does not replace the cookie.
Process pages retain input renewal, including valid input in flight at pause.
After a workbench exchange, only input started later may extend the displayed
process deadline. Earlier deadlines can advance the next check without expiring
a page. Workbenches sharing a preview origin can send each other the same
scheduling hint over BroadcastChannel. It never grants access or carries a ticket.
If parsing/autofocus still moves focus into an unready or paused frame, a deferred
ownership check returns it only to a connected, usable host target (or the owning
workbench region). It never pulls focus back from another host control or an
inactive window, and does not provide the keyboard security boundary.
Old hosts omit the flag and retain their existing gateway behavior. Direct-HTML
fixtures exercise legacy parent-frame handling, not this production input bridge.
An unchanged `starting` process receives bounded,
read-only status retries; exhaustion keeps its document with a nonfatal starting
message and an explicit reopen control. Changed sources can replace a process that is still starting. Automatic recovery checks the latest accepted grant deadline
before each readiness retry and before accepting a result; expiry requires explicit input.

An interrupted, unacknowledged launch retains its exact request and idempotency ID.
Recovery may retry that receipt only under its original study, environment, epoch
and saved-source binding. Older hosts use the original learning revision. Each retry
uses the original ID and inputs. Any successful response to
that exact launch acknowledges it, including a late response whose document is no
longer accepted. A newer version discards the obsolete request and inspects current
state instead. Document replacement intent remains independent until the current
candidate is ready, including the initial launch. When an open response disagrees
with the observed run, the client checks status before mounting the document.
An older host can supply a port grant without a run ID. The client identifies
the serving process before mounting that grant. After initial authorization or
readiness failure, explicit reopen obtains a fresh ticket instead of retaining a
never-ready document. If a replacement fixed page fails to load, Reopen retries
the document grant while the service stays running. A successfully ready
document still keeps its client state
when the process is unchanged. Explicit reopen rechecks pending source recovery, including
when its preceding automatic status response crossed the grant-expiry boundary.

The owned gateway shell loads standalone HTML from the root URL with a reserved query selector. Root API requests and ordinary forms reach the application; the selector is stripped from implicit POST submissions. Standalone bootstrap checks the signed binding before setting the cookie. Serving the document still validates the live provider. Legacy applications still load from their own root. The shell reports readiness only after its nested same-origin HTML
document completes. Workbench promotion checks the exact current candidate window
and isolated origin; an application frame's own messages cannot promote it. Shell
load and authorization alone are insufficient. Auth/load failures retain the old
document. Missing readiness exposes a document-only retry after 15 seconds for standalone previews. Legacy previews retain the 60-second readiness budget.
Static bootstrap failure messages contain no credentials and cannot renew access.
After its static bootstrap starts, the shell applies an additional `script-src 'none'`
CSP policy before authorization or app loading. Existing callbacks continue, while
new shell scripts are blocked even with a copied nonce or a nonce learned from CSP
violation reports. Removing or changing the policy element cannot relax the applied
policy. The nested app is a separate document and retains its own script policy.
This hardens shell script-injection readiness claims; it does not introduce a new
isolation boundary between the same-origin app and its shell.
Deploy the main app and preview gateway from the same revision. An old workbench
ignores new readiness messages; a new workbench with an old gateway reaches that
bounded failure rather than silently discarding the previous page or waiting forever.

## Course guidance

Keep the application description short. Put ordinary actions in the application itself and explain unfinished functions or operation errors when they occur. Application-specific state persistence belongs in the course guide, not a universal platform notice. The optional help control contains secondary instructions. Agents must describe the dock and current controls from product context; no course should continue directing learners to an application dialog.

## Sharing and Java integration

Open in new tab is temporary preview access, not public publication. This change introduces no public sharing/revocation API and does not make preview grants into stable work links. Public sharing still needs an explicit audience/interface policy, revocation and coordination with environment inactivity and cost management. Input in a separate browser tab is outside the workbench and does not renew its activity lease.

The existing Python and Java runtime profiles use the same preview endpoint. Java builds declared sources before starting the main class. Additional languages need a supported sandbox toolchain and execution profile.

## Beta review follow-ups

- File-link ranges are one-shot navigation requests, consumed in the workspace after Monaco applies them. Switching files cannot replay an old selection; clicking the link again creates a fresh request.
- Collapsed application panels cannot participate in user resizing. The iframe remains mounted, while the visible workspace/assistant divider resizes only the visible panes.
- Recovering an acknowledged learner save uses authoritative change ranges, including an empty list, without erasing later typing. Retrying a teaching turn uses the current UI locale as control metadata, never new learner feedback.
- Reports resolve committed learner handoffs before sampling. Hidden SDK message frames do not consume visible-history quotas; oversized canonical handoff text is excerpted with omission markers rather than dropping its identity; ordinary SDK payloads retain their byte ceiling. Raw durable history and the existing projection budgets remain intact.
- Completed learning evidence is immutable. Restoring its runtime application workspace cannot reopen teaching or revoke recorded completion. A state-preserving operational revision carries saved report analysis and any active report claim forward atomically; actual learning changes still invalidate analysis.
- Report analysis retains its existing 90-second budget across model resolution, primary and fallback, below the two-minute claim expiry. This does not limit teaching Agent duration, tool calls, reasoning or output.
