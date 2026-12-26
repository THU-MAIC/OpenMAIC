import type { StageMetaRow } from './stage-meta';

export type DocumentAccess = 'allow' | 'forbid' | 'not-found';
export type StageMetaReader = (stageId: string) => Promise<StageMetaRow | null>;

const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/**
 * Whether a stage id is one the document read path can address at all. The
 * library listing applies the same rule to the ids a host provider returns.
 */
export function isQueryableSegment(value: string): boolean {
  return (
    value !== '' &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('\0') &&
    !LONE_SURROGATE.test(value)
  );
}

/**
 * The course a request reads: `GET /documents/{id}` or one page of it,
 * `GET /documents/{id}/scenes/{sceneId}`. These are all a client may do with
 * documents here; courses are written through the Runtime.
 */
export function documentRead(method: string, url: string): string | undefined {
  if (method !== 'GET') return undefined;
  let parts: string[];
  try {
    parts = new URL(url, 'http://documents.invalid').pathname
      .split('/')
      .slice(1)
      .map((part) => decodeURIComponent(part));
  } catch {
    return undefined;
  }
  const [root, stageId, scenes, sceneId] = parts;
  if (root !== 'documents' || stageId === undefined || !isQueryableSegment(stageId)) {
    return undefined;
  }
  if (parts.length === 2) return stageId;
  return parts.length === 4 && scenes === 'scenes' && isQueryableSegment(sceneId!)
    ? stageId
    : undefined;
}

/** Whoever has the id of a course that is there may read it. */
export async function decideDocumentAccess(
  stageId: string | undefined,
  readMeta: StageMetaReader,
): Promise<DocumentAccess> {
  if (stageId === undefined) return 'forbid';
  const meta = await readMeta(stageId);
  return meta && meta.deletedAt === null ? 'allow' : 'not-found';
}
