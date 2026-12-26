import type { Queryable } from '@openmaic/storage/runtime/pg';
import { NATIVE_CHAT_KIND, NATIVE_CHAT_PREFIX } from '@/lib/persistence/native-chat-log';
import type { ClassroomChatList } from '@/runtime/contract';

export type ChatPosition = { createdAt: number; id: string };

type Opening = {
  id: string;
  created_at: string;
  instance: string | null;
  preview: string | null;
  scene: string | null;
  action: string | null;
};

// Native appends don't update the session timestamp. Page by creation and read
// only the opening record of each result, even after a replacement or a claim.
export async function listNativeChats(
  db: Queryable,
  learner: string,
  courseId: string,
  limit: number,
  previewLength: number,
  after?: ChatPosition,
) {
  const { rows } = await db.query<Opening>(
    `WITH page AS MATERIALIZED (
       SELECT s.id, s.created_at FROM runtime_sessions s
       JOIN stage_meta m ON m.stage_id=s.stage_id AND m.deleted_at IS NULL
       WHERE s.stage_id=$1 AND s.learner_key=$2 AND s.kind=$3
         AND s.status='active' AND starts_with(s.id,$4)
         AND ($5::text IS NULL OR (s.created_at,s.id) < ($5,$6))
       ORDER BY s.created_at DESC,s.id DESC LIMIT $7
     )
     SELECT p.id, p.created_at, r.data#>>'{payload,instanceId}' AS instance,
            left(r.data#>>'{payload,question}',$8) AS preview,
            r.data#>>'{payload,selection,sceneId}' AS scene,
            r.data#>>'{payload,selection,discussionActionId}' AS action
       FROM page p LEFT JOIN runtime_records r ON r.session_id=p.id AND r.seq=0
         AND r.data#>>'{payload,type}'='accepted'
       ORDER BY p.created_at DESC,p.id DESC`,
    [
      courseId,
      learner,
      NATIVE_CHAT_KIND,
      NATIVE_CHAT_PREFIX,
      after ? new Date(after.createdAt).toISOString() : null,
      after ? NATIVE_CHAT_PREFIX + after.id : null,
      limit + 1,
      previewLength,
    ],
  );
  const chats: ClassroomChatList['chats'] = rows.slice(0, limit).map((row) => {
    const id = row.instance;
    if (!id || row.id !== NATIVE_CHAT_PREFIX + id)
      throw new Error('Invalid classroom chat opening ID');
    const opening = { id, courseId, createdAt: Date.parse(row.created_at) };
    if (row.action && row.scene)
      return { ...opening, kind: 'discussion', sceneId: row.scene, discussionActionId: row.action };
    if (!row.preview || row.action !== null)
      throw new Error('Invalid classroom chat opening content');
    return { ...opening, kind: 'question', questionPreview: row.preview };
  });
  return { chats, next: rows.length > limit ? chats.at(-1) : undefined };
}
