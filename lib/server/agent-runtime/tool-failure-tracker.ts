import { createHash } from 'node:crypto';
import type { AgentEvent } from '@earendil-works/pi-agent-core';

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}

function digest(value: unknown) {
  const json = JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return createHash('sha256').update(json).digest('hex');
}

function operation(tool: string, input: unknown) {
  const args = { ...fields(input) };
  if (tool === 'edit_deck' && args.op === 'delete') {
    for (const key of ['title', 'type', 'orderedIds', 'atOrder']) delete args[key];
    if (
      args.content &&
      typeof args.content === 'object' &&
      !Array.isArray(args.content) &&
      !Object.keys(args.content).length &&
      Array.isArray(args.actions) &&
      !args.actions.length
    ) {
      delete args.content;
      delete args.actions;
    }
  }
  if (tool === 'patch_stage') delete args.intent;
  return { stage: digest([args.stageId]), key: digest([tool, args]) };
}

function category(code: string) {
  if (/^(429|rate-limited|rate-limit-exceeded|too-many-requests)$/.test(code)) return 'rate-limit';
  if (/^(401|403|unauthorized|forbidden|invalid-api-key|write-refused|access-denied)$/.test(code))
    return 'authentication';
  if (
    /^(no-provider|provider-disabled|unsupported-provider|missing-api-key|missing-model|invalid-options|unavailable|provider-quota-exhausted|insufficient-quota)$/.test(
      code,
    )
  )
    return 'configuration';
  if (
    /^(408|500|502|503|504|timeout|etimedout|econnreset|eai-again|network-error|upstream-error)$/.test(
      code,
    )
  )
    return 'transient';
  if (
    /^(document-unavailable|write-unconfirmed|storage-error|save-failed|persistence-error)$/.test(
      code,
    )
  )
    return 'persistence';
  if (
    /^(page-not-found|scene-not-found|anchor-not-found|ambiguous-order|invalid-order|invalid-order-list)$/.test(
      code,
    )
  )
    return 'reference';
  if (
    /^(invalid-insert-payload|invalid-widget-outline|invalid-media-description|invalid-media-src|no-actions|narration-failed)$/.test(
      code,
    )
  )
    return 'content';
  if (
    /^(validation|invalid-arguments|content-requires-insert|widget-requires-interactive|design-requires-slide|missing-title-or-brief|too-many-media|pbl-type-change)$/.test(
      code,
    )
  )
    return 'validation';
  return 'unknown';
}

function failure(result: unknown) {
  const { details, content } = fields(result);
  const d = fields(details);
  const clip = Array.isArray(d.failed) ? fields(d.failed[0]).reason : undefined;
  const text = Array.isArray(content) ? fields(content.at(-1)).text : undefined;
  let feedback: unknown;
  if (typeof text === 'string') {
    if (text.startsWith('Validation failed for tool "')) feedback = 'validation';
    else if (/^Tool ".+" exceeded its .*execution budget/.test(text)) feedback = 'timeout';
    else if (text.trimStart().startsWith('{"success":false,')) {
      try {
        feedback = JSON.parse(text).error?.code;
      } catch {
        /* Unstructured result. */
      }
    }
  }
  const candidates = [
    d.refused ? 'write-refused' : undefined,
    clip,
    d.errorCode,
    d.reason,
    d.error,
    d.blocked,
    d.statusCode,
    d.status,
    feedback,
  ]
    .filter((v) => typeof v === 'string' || typeof v === 'number')
    .map((v) => String(v).toLowerCase().replaceAll('_', '-'));
  const code = candidates.find((c) => category(c) !== 'unknown') ?? candidates[0] ?? 'unknown';
  return { category: category(code), code, failedOp: d.failedOp };
}

const writes = new Set([
  'edit_deck',
  'generate_scene',
  'duplicate_scene',
  'patch_stage',
  'generate_actions',
]);
const capacity = 256;

/** Observation only. Scope counters to a user request in one live runner. */
export class ToolFailureTracker {
  private pending = new Map<string, ReturnType<typeof operation>>();
  private counts = new Map<
    string,
    { stage: string; key: string; tool: string; occurrences: number }
  >();

  observe(event: AgentEvent) {
    try {
      if (event.type === 'message_end' && event.message.role === 'user') {
        this.pending.clear();
        this.counts.clear();
      }
      if (event.type === 'tool_execution_start') {
        if (this.pending.size >= capacity) this.pending.delete(this.pending.keys().next().value!);
        this.pending.set(event.toolCallId, operation(event.toolName, event.args));
      }
      if (event.type !== 'tool_execution_end') return;
      const op = this.pending.get(event.toolCallId);
      this.pending.delete(event.toolCallId);
      if (!op) return;
      if (!event.isError) {
        const changed =
          writes.has(event.toolName) ||
          (event.toolName === 'generate_tts' &&
            fields(fields(event.result).details).changed === true);
        for (const [id, item] of this.counts) {
          if (item.key === op.key || (changed && item.stage === op.stage)) this.counts.delete(id);
        }
        return;
      }
      const reason = failure(event.result);
      const fingerprint = digest([op.key, reason.code, reason.failedOp]);
      const occurrences = (this.counts.get(fingerprint)?.occurrences ?? 0) + 1;
      this.counts.delete(fingerprint);
      if (this.counts.size >= capacity) this.counts.delete(this.counts.keys().next().value!);
      this.counts.set(fingerprint, { ...op, tool: event.toolName, occurrences });
      let toolFailures = 0;
      for (const item of this.counts.values()) {
        if (item.stage === op.stage && item.tool === event.toolName)
          toolFailures += item.occurrences;
      }
      return {
        category: reason.category,
        fingerprint,
        toolFailures,
        occurrences,
        repeated: occurrences > 1,
      };
    } catch {
      // Diagnostics must never interrupt execution, even for non-JSON arguments.
      return;
    }
  }
}
