import { canonicalizeStoredOwner } from '@/lib/persistence/owner-merges';
import { getGenerationRunHooks } from '@/lib/server/generation-run-hooks/registry';
import { runGenerationExecution } from '@/lib/server/generation-run-hooks/runtime';
import { backgroundWorkspaceId } from '@/lib/server/model-config/runtime';
import { createLogger } from '@/lib/logger';
import {
  CONVERSATION_TITLE_TIMEOUT_MS,
  generateConversationTitle,
} from './conversation-title-generator';
import { getAgentSessionStore } from './store';

const log = createLogger('ConversationTitleTask');

/**
 * How long a reserved but unwritten title is left to the process that reserved
 * it. Past this, its one bounded model request has ended or died with it.
 */
const TITLE_RECOVERY_DELAY_MS = CONVERSATION_TITLE_TIMEOUT_MS + 5_000;

/** Sessions this process is already recovering, so quick successive claims share one attempt. */
const recovering = new Set<string>();

async function claimTitleText(
  sessionId: string,
  ownerId: string,
  options?: { resume: true },
): Promise<string | null> {
  try {
    const store = await getAgentSessionStore();
    return await store.claimAutomaticSessionTitle(sessionId, ownerId, options);
  } catch (error) {
    log.error(`session ${sessionId}: automatic title claim failed`, error);
    return null;
  }
}

async function generateAndCommit(
  sessionId: string,
  ownerId: string,
  visibleUserText: string,
): Promise<void> {
  let title: string | null;
  try {
    const wrapped = getGenerationRunHooks().wrapExecution !== undefined;
    const execution = await runGenerationExecution(
      {
        kind: 'session-title',
        sessionId,
        ownerId,
        currentOwnerId: wrapped ? await canonicalizeStoredOwner(ownerId) : ownerId,
      },
      async () => generateConversationTitle(visibleUserText, await backgroundWorkspaceId(ownerId)),
    );
    // The host refused it: the conversation goes on, named by its prompt.
    if (!execution.ran) throw execution.error;
    title = execution.value;
  } catch (error) {
    log.error(`session ${sessionId}: automatic title generation failed`, error);
    return;
  }
  if (title === null) return;

  try {
    // Conditional on the reservation: a title the user set meanwhile stays.
    const store = await getAgentSessionStore();
    await store.setAutomaticSessionTitle(sessionId, ownerId, title);
  } catch (error) {
    log.error(`session ${sessionId}: automatic title commit failed`, error);
  }
}

async function runConversationTitleTask(sessionId: string, ownerId: string): Promise<void> {
  const text = await claimTitleText(sessionId, ownerId);
  if (text !== null) await generateAndCommit(sessionId, ownerId, text);
}

/**
 * Title a session whose opening text has just been committed. Runs in this
 * process beside the caller and never rejects; if the process stops first,
 * {@link recoverConversationTitle} finishes the job.
 */
export function scheduleConversationTitle(sessionId: string, ownerId: string): void {
  void runConversationTitleTask(sessionId, ownerId);
}

async function runTitleRecovery(sessionId: string, ownerId: string): Promise<void> {
  let text = await claimTitleText(sessionId, ownerId);
  if (text === null) {
    // Titled, renamed, or reserved by an attempt that may still be running
    // here or in another process. Look again once it cannot be.
    await new Promise<void>((resolve) => setTimeout(resolve, TITLE_RECOVERY_DELAY_MS).unref());
    text = await claimTitleText(sessionId, ownerId, { resume: true });
  }
  if (text !== null) await generateAndCommit(sessionId, ownerId, text);
}

/**
 * Called when a runner claims a session that has no title: generate the one an
 * earlier process never started or never finished. One attempt per claim.
 */
export function recoverConversationTitle(sessionId: string, ownerId: string): void {
  if (recovering.has(sessionId)) return;
  recovering.add(sessionId);
  void runTitleRecovery(sessionId, ownerId).finally(() => recovering.delete(sessionId));
}
