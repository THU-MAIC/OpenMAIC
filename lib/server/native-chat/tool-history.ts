import { isDeepStrictEqual } from 'node:util';
import type { AgentToolAttemptKey } from '@/lib/agent/runtime/tool-observer';
import type { TurnEvent } from './events';

export type Marker =
  | Exclude<TurnEvent, { type: 'text' | 'action' | 'step_end' | 'cue_user' | 'generated' }>
  | { type: 'text'; messageId: string; displayed: boolean };

type Run = Extract<Marker, { runId: string }>;
type Tool = Extract<Marker, { stepKey: unknown }>;
function key({ runId, stepSeq, attemptSeq, toolCallId }: Omit<AgentToolAttemptKey, 'toolName'>) {
  return JSON.stringify([runId, stepSeq, attemptSeq, toolCallId]);
}

// The enclosing execution is already isolated by the replay boundary. Never
// infer a pairing from provider IDs alone, even within a single model step.
export function historicalTools(events: Marker[]) {
  const result = new Map<string, string>();
  const attempts = Map.groupBy(
    events.filter((e): e is Tool => 'stepKey' in e),
    (e) => key({ ...e.stepKey, ...e }),
  );
  const runs = events.filter((e): e is Run => e.type === 'run_start' || e.type === 'run_end');
  const children = runs.filter((e) => e.type === 'run_start' && e.actor === 'child');
  const rank = new Map(events.map((e, i) => [e, i]));
  const index = (e: Marker) => rank.get(e)!;
  const skipped = new Set<number>();
  const pairs = [];
  for (const [id, group] of attempts) {
    const [call, end] = group;
    if (group.length !== 2 || call.type !== 'tool_start' || end.type !== 'tool_end') continue;
    const { toolName, maxResults } = call;
    const { outcome, facts } = end;
    if (outcome !== 'ok' && outcome !== 'error') continue;
    let detail = '';
    switch (toolName) {
      case 'web_search':
        if (maxResults !== undefined) detail += ' maxResults=' + maxResults;
        if (facts?.sourceCount !== undefined) detail += ' sourceCount=' + facts.sourceCount;
        break;
      case 'fetch_url':
        if (facts?.truncated !== undefined) detail += ' truncated=' + facts.truncated;
        break;
      case 'read':
        if (facts?.lines !== undefined) detail += ' lines=' + facts.lines;
        break;
      case 'spotlight':
        if (facts?.dispatched) detail += ' dispatched';
        break;
      case 'call_agent':
        // An unavailable agent returns before consuming pending scene evidence.
        if (facts?.skipped) {
          skipped.add(index(call));
          continue;
        }
        break;
      case 'read_scene':
        break;
      default:
        // A complete private pair accounts for its attempts, but supplies
        // no evidence to future turns. Unknown or broken pairs still fail closed.
        if (!call.rehearsal) continue;
    }
    pairs.push({
      id,
      run: call.stepKey.runId,
      name: toolName,
      start: index(call),
      end: index(end),
      rehearsal: call.rehearsal,
      text: toolName + ' → ' + outcome + detail,
    });
  }

  for (const child of children) {
    const { parentAttempt: p, runId, messageId, agentId } = child;
    if (!p || p.toolName !== 'call_agent' || !messageId || !agentId) continue;
    const parent = pairs.find((pair) => pair.name === 'call_agent' && pair.id === key(p));
    const director = runs.filter((r) => r.runId === p.runId && r.type === 'run_start');
    const run = runs.filter((r) => r.runId === runId);
    const end = run[1];
    if (
      !parent ||
      director.length !== 1 ||
      director[0].actor !== 'director' ||
      index(director[0]) >= parent.start ||
      run.length !== 2 ||
      run[0] !== child ||
      end.type !== 'run_end' ||
      end.actor !== 'child' ||
      end.outcome !== 'completed' ||
      end.messageId !== messageId ||
      end.agentId !== agentId ||
      !isDeepStrictEqual(end.parentAttempt, p) ||
      children.some(
        (c) =>
          c !== child &&
          (c.messageId === messageId || (c.parentAttempt && key(c.parentAttempt) === parent.id)),
      )
    )
      continue;

    const speakers = events.filter((e) => 'data' in e && e.data.messageId === messageId);
    const [open, close] = speakers;
    const speech = events.filter((e) => e.type === 'text').filter((e) => e.messageId === messageId);
    if (
      speakers.length !== 2 ||
      open.type !== 'agent_start' ||
      close.type !== 'agent_end' ||
      open.data.agentId !== agentId ||
      close.data.agentId !== agentId ||
      !speech.length ||
      speech.some((e) => !e.displayed)
    )
      continue;
    const last = index(speech.at(-1)!);
    if (
      !(
        parent.start < index(open) &&
        index(open) < index(child) &&
        index(child) < index(speech[0]) &&
        last < index(end) &&
        index(end) < index(close) &&
        index(close) < parent.end
      )
    )
      continue;

    // A scene read supplies the next delegation. A child result must precede
    // spoken text, not merely have completed somewhere in the same run.
    const previous = events.findLastIndex(
      (e, i) =>
        i < parent.start &&
        e.type === 'tool_start' &&
        e.stepKey.runId === p.runId &&
        e.toolName === 'call_agent' &&
        !skipped.has(i),
    );
    const nested = pairs.filter((x) => x.run === runId);
    if (
      nested.length * 2 !==
        events.filter((e) => 'stepKey' in e && e.stepKey?.runId === runId).length ||
      nested.some(
        (x) =>
          x.start <= index(child) ||
          x.end >= index(end) ||
          x.name === 'call_agent' ||
          x.name === 'read_scene',
      )
    )
      continue;
    const notes = pairs.filter(
      (x) =>
        !x.rehearsal &&
        (x === parent ||
          (x.name === 'read_scene' &&
            x.run === p.runId &&
            x.start > Math.max(previous, index(director[0])) &&
            x.end < parent.start) ||
          (x.run === runId && x.start > index(child) && x.end < last)),
    );
    // The reply already conveys a successful delegation.
    if (notes.length === 1 && parent.text === 'call_agent → ok') continue;
    result.set(
      messageId,
      '[Historical tools for this reply, not current evidence: ' +
        notes.map((x) => x.text).join(', ') +
        ']',
    );
  }
  return result;
}
