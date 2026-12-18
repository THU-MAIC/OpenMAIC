/**
 * A page the agent writes itself: one `edit_deck` insert carrying its content.
 *
 * The model spends minutes producing that call's arguments, and the tool itself
 * runs in an instant, so the page has to show as being written while the
 * arguments stream, before `tool_execution_start` exists.
 */
interface PageInsertProbe {
  readonly toolName?: string;
  readonly toolArgs?: Readonly<Record<string, unknown>>;
}

export function isPageInsert({ toolName, toolArgs }: PageInsertProbe): boolean {
  // `op` may arrive after the content, or not at all: only an insert has content.
  return (
    toolName === 'edit_deck' &&
    (toolArgs?.op ?? 'insert') === 'insert' &&
    typeof toolArgs?.content === 'object'
  );
}

/** The page inserts in an assistant message, complete or still streaming. */
export function pageInsertCallsIn(
  blocks: readonly unknown[],
): { id: string; args: Record<string, unknown> }[] {
  return blocks.flatMap((block) => {
    const call = block as { type?: string; id?: string; name?: string; arguments?: unknown };
    if (call?.type !== 'toolCall' || !call.id || typeof call.arguments !== 'object') return [];
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    if (!isPageInsert({ toolName: call.name, toolArgs: args })) return [];
    // Only what the card names. The page body is large and arrives in full with
    // the execution event.
    const { op, type, title, atOrder, stageId } = args;
    return [{ id: call.id, args: { op, type, title, atOrder, stageId, content: {} } }];
  });
}

/** Tools that work on a page at a known order. Only a checkpoint makes it visible. */
export const PAGE_GENERATION_TOOLS: ReadonlySet<string> = new Set([
  'generate_scene',
  'write_project',
  'edit_project_file',
  'check_project',
  'publish_project',
]);
