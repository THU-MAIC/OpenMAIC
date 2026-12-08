import type { LearningCommand } from './runtime';
import type { AgentSessionStatus } from '@openmaic/storage';
import type { ReplyDisplayCursor } from '@/lib/pbl/v3/conversation';
import { projectConversation } from './conversation';
import { readConversationHistory } from './conversation-history';
import type { LearningStore, RoleBinding, Study } from './store';
import { stageOpened } from '@/lib/pbl/v3/domain/orchestration/transition';
import type { PoolClient } from 'pg';
import type { ProduceStage } from './stage-artifact';

export function unfinishedFourStageOpening(row: Study) {
  return (
    row.state.journey === 'four-stage' &&
    row.state.status !== 'completed' &&
    !stageOpened(row.state)
  );
}

/** Pause is scoped to this visit to the stage. Asking a question does not use it up. */
export async function pausedOpening(store: LearningStore, sessionId: string) {
  const { rows } = await store.pool.query<{
    input_seq: number;
    latest_is_opening: boolean;
    legacy: boolean;
  }>(
    `SELECT i.seq AS input_seq, (i.data->>'pblOpening') IS NOT DISTINCT FROM 'true' AS latest_is_opening,
            control.type='pbl_stage_entered' AS legacy
       FROM agent_sessions s
       CROSS JOIN LATERAL (SELECT seq,data FROM agent_session_events WHERE session_id=s.id AND type='user_message'
                           ORDER BY seq DESC LIMIT 1) i
       CROSS JOIN LATERAL (SELECT type FROM agent_session_events WHERE session_id=s.id
                           AND type IN ('pbl_stage_entered','pbl_opening_paused','pbl_opening_resumed')
                           ORDER BY seq DESC LIMIT 1) control
      WHERE s.id=$1 AND s.deleted_at IS NULL AND (control.type='pbl_opening_paused'
         OR (control.type='pbl_stage_entered' AND s.status='cancelled' AND i.data->>'pblOpening'='true'))`,
    [sessionId],
  );
  return rows.at(0);
}

/** Preserve the learner's current net edits. A file restored to the stage baseline can be produced again. */
export async function savedOpeningEdits(
  store: LearningStore,
  row: Study,
  stage: ProduceStage,
  files: Record<string, string> | null,
  artifactSaved: boolean,
  includePartnerEdits: boolean,
) {
  const milestone = row.state.position.milestoneId!;
  const { rows } = await store.pool.query<{ path: string }>(
    `SELECT DISTINCT unnest(ARRAY[detail->>'path',detail->>'destination']) AS path FROM pbl_v3_evidence
     WHERE study_id=$1 AND milestone_id=$2 AND stage_index=$3 AND kind='file-edit' AND (actor='learner' OR ($4 AND actor=$5))`,
    [row.id, milestone, row.state.position.stageIndex, includePartnerEdits, stage.agent],
  );
  const paths = new Set(rows.map((r) => r.path).filter(Boolean));
  if (!paths.size || !files) return paths;
  if (stage.writes === 'plan') return artifactSaved ? paths : new Set<string>();
  const {
    rows: [snapshot],
  } = await store.pool.query<{ files: Record<string, string> }>(
    `SELECT detail->'files' AS files FROM pbl_v3_evidence
     WHERE study_id=$1 AND milestone_id=$2 AND kind='artifact' AND detail->>'artifactKind'='plan'
       AND detail->>'fingerprint'=$3 ORDER BY id DESC LIMIT 1`,
    [row.id, milestone, row.state.collected[milestone]?.plan?.workspaceRevisionId],
  );
  if (snapshot?.files)
    for (const path of paths) if (snapshot.files[path] === files[path]) paths.delete(path);
  return paths;
}

/** Fence the observed turn. A legacy Stop signals its worker. An accepted replacement
 * already holds the study lock and retires the old claim in the new input's transaction. */
export async function stopFourStageTurn(
  store: LearningStore,
  row: Study,
  binding: RoleBinding,
  command: LearningCommand,
  db: PoolClient,
) {
  const { expectedTurn: expected, revision, displayCursor: suppliedCursor } = command;
  const replacementCommandId = command.type === 'chat' ? command.id : undefined;
  const {
    rows: [session],
  } = await db.query<{ status: AgentSessionStatus }>(
    `SELECT s.status FROM agent_sessions s JOIN pbl_v3_roles r ON r.session_id=s.id
     WHERE s.id=$1 AND r.stage_key=$2 AND ($3 OR s.status IN ('queued','running'))
       AND s.cancel_requested_at IS NULL AND s.deleted_at IS NULL FOR UPDATE OF s`,
    [binding.session_id, binding.stage_key, !!replacementCommandId],
  );
  if (!session) return false;
  const live = session.status === 'queued' || session.status === 'running';
  const {
    rows: [input],
  } = await db.query<{ seq: number; token: number; opening: boolean; revision: number }>(
    `SELECT e.seq,(e.data->>'pblOpening') IS NOT DISTINCT FROM 'true' AS opening, st.revision,
            (SELECT max(seq) FROM agent_session_events WHERE session_id=$1 AND type IN ('user_message','pbl_turn_retried')) AS token
       FROM pbl_v3_studies st CROSS JOIN LATERAL
         (SELECT seq,data FROM agent_session_events WHERE session_id=$1 AND type='user_message' ORDER BY seq DESC LIMIT 1) e
       WHERE st.id=$2 AND st.state#>>'{position,milestoneId}'=$3 AND st.state#>>'{position,stageIndex}'=$4`,
    [
      binding.session_id,
      row.id,
      row.state.position.milestoneId,
      String(row.state.position.stageIndex),
    ],
  );
  if (
    !input ||
    (expected
      ? expected.sessionId !== binding.session_id || expected.inputSeq !== input.token
      : revision !== input.revision)
  )
    return false;
  const agents = store.agentStore(db);
  let cursor: ReplyDisplayCursor | undefined;
  let visiblePartIds: string[] | undefined;
  let hiddenFrom: number | undefined;
  let target = suppliedCursor;
  if (replacementCommandId && expected && suppliedCursor === null) {
    // The worker may have finished since the learner paused. Only events after
    // this guarded input (or retry) were still unseen when the question replaced it.
    hiddenFrom = input.token + 1;
    if (input.token === input.seq) {
      cursor = { replyId: `${binding.session_id}:turn-${input.seq}`, partId: null };
      visiblePartIds = [];
    } else {
      // A retry can continue an earlier, partially displayed answer in its bubble.
      const {
        rows: [retry],
      } = await db.query<{ cursor: ReplyDisplayCursor | null }>(
        `SELECT data->'displayCursor' AS cursor FROM agent_session_events
         WHERE session_id=$1 AND seq=$2 AND type='pbl_turn_retried'`,
        [binding.session_id, input.token],
      );
      target = retry?.cursor;
    }
  }
  if (expected && target && typeof target.replyId === 'string') {
    const through = await agents.lastEventSeq(binding.session_id);
    const events = await readConversationHistory(db, binding.session_id, through, 1000);
    const replies = projectConversation(events, binding.role, live, session.status).filter(
      (entry) => entry.inputId === input.seq && entry.speaker === binding.role && !entry.boundary,
    );
    const index = replacementCommandId
      ? replies.findIndex((entry) => target.replyId === `${binding.session_id}:${entry.id}`)
      : replies.length - 1;
    const reply = replies[index];
    if (
      reply?.inputId === input.seq &&
      reply.speaker === binding.role &&
      target.replyId === `${binding.session_id}:${reply.id}`
    ) {
      const { replyId, partId, offset } = target;
      const part = reply.parts.find((item) => item.id === partId);
      if ((partId === null || part?.kind === 'tool') && offset === undefined)
        cursor = { replyId, partId };
      else if (
        part &&
        part.kind !== 'tool' &&
        typeof offset === 'number' &&
        Number.isSafeInteger(offset) &&
        offset >= 0 &&
        offset <= part.text.length &&
        partId !== null
      )
        cursor = { replyId, partId, offset };
      if (cursor && replacementCommandId) {
        // Store identities only. An older history page can contain some of the
        // displayed parts without containing this reply's start or its cutoff.
        const end = part ? reply.parts.indexOf(part) + 1 : 0;
        visiblePartIds = reply.parts.slice(0, end).map((item) => item.id);
      }
      const following = replies[index + 1];
      // Each independently displayed worker reply starts at its durable event sequence.
      if (cursor && following)
        hiddenFrom = Math.min(hiddenFrom ?? Infinity, Number(following.id.slice('turn-'.length)));
    }
  }
  if (replacementCommandId && target != null && !cursor) return false;
  // A replacement and its preceding cutoff commit together. A finished answer
  // keeps its real verdict even if the learner was still reading its prefix.
  if (live || cursor || hiddenFrom !== undefined)
    await agents.appendControlEvent(binding.session_id, {
      ts: Date.now(),
      type: 'pbl_turn_paused',
      data: {
        inputSeq: input.seq,
        turnSeq: input.token,
        ...(cursor && { displayCursor: cursor }),
        ...(replacementCommandId && {
          supersededBy: replacementCommandId,
          ...(visiblePartIds && { visiblePartIds }),
          ...(hiddenFrom !== undefined && { hiddenFrom }),
        }),
      },
    });
  if (input.opening && unfinishedFourStageOpening(row))
    await agents.appendControlEvent(binding.session_id, {
      ts: Date.now(),
      type: 'pbl_opening_paused',
      data: { inputSeq: input.seq },
    });
  if (live) {
    // The replacement holds the study lock through admission. In-flight workspace
    // tools have relinquished it; fence their old claim before granting the new one.
    await agents.requestCancel(binding.session_id, {
      settle: !!replacementCommandId || session.status === 'queued',
    });
  }
  return true;
}
