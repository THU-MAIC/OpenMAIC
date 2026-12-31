import type { ClaimedAgentSession } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';
import { enumerateAssetManifest, type AssetManifestDocument } from '@openmaic/dsl';
import { validateAppScene } from '@/lib/document-store/validators';
import { collectAssetRefs } from '@/lib/export/html-asset-inventory';
import { assetPrincipalForOwner } from '@/lib/persistence/owner-assets';
import {
  assertCourseTaskAuthorized,
  courseTaskMediaAllowed,
  courseTaskScriptedAllowed,
} from '@/lib/server/sessions/course-task-policy';
import {
  CourseTaskError,
  COURSE_TASK_VALIDATION_MARKER,
} from '@/lib/server/sessions/course-task-types';
import type { Scene } from '@/lib/types/stage';
import { pageContentGaps } from './course-edit/page-content-gaps';
import { resolveRunnerCapabilities } from './capability-tools';
import type { CourseDocument, CourseStore } from './course-tools';
import type { InteractiveRuntimeClient } from './interactive-runtime';
import { getSessionMaterialQueryable } from './session-materials';
import { getOwnerScopedDocumentStore } from './owner-scoped-documents';

const PLAYABLE_MIME =
  /^(image\/(png|jpeg|gif|webp|avif)|audio\/(mpeg|mp3|wav|x-wav|mp4|ogg|webm|aac|flac))$/i;

/** Validation feedback rounds after the agent's first finished turn. */
const MAX_VALIDATION_ROUNDS = 3;

const allowed = new Set([
  'read',
  'rename_stage',
  'read_stage',
  'grep_stage',
  'list_scenes',
  'list_course_issues',
  'edit_deck',
  'patch_stage',
  'generate_image',
  'generate_tts',
]);

function refuse(): never {
  throw new CourseTaskError('TASK_FORBIDDEN');
}

/** A scripted page must carry its own network-blocking CSP: any player's iframe runs it. */
function interactiveHtmlIssue(html: string): string | null {
  const headEnd = html.search(/<\/head\s*>|<body\b/i);
  const head = headEnd === -1 ? html : html.slice(0, headEnd);
  const metas = head.match(/<meta\b[^>]*>/gi) ?? [];
  const restricted = metas.some((tag) => {
    if (!/http-equiv\s*=\s*["']?content-security-policy\b/i.test(tag)) return false;
    const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const policy = content?.[1] ?? content?.[2] ?? content?.[3] ?? '';
    return (
      /(?:^|;)\s*default-src\s+'none'/i.test(policy) &&
      /(?:^|;)\s*connect-src\s+'none'/i.test(policy)
    );
  });
  return restricted
    ? null
    : "html must include a Content-Security-Policy meta tag in its head that blocks network access (default-src 'none'; connect-src 'none')";
}

/** One lease, one preallocated document. Even the underlying owner store normally
 * permits by-id reads, so expose just the operations these tools use. */
export async function unattendedCourse(
  meta: ClaimedAgentSession,
  mutationFence: (tx: Queryable) => Promise<void>,
) {
  const { ownerId, stageId } = meta;
  const authorize = (tx?: Queryable) => assertCourseTaskAuthorized(meta, tx);
  await authorize();
  const [image, tts, interactive] = await Promise.all([
    courseTaskMediaAllowed(meta, 'image'),
    courseTaskMediaAllowed(meta, 'tts'),
    courseTaskScriptedAllowed(meta),
  ]);
  const permissions = { image, tts, interactive };
  const capabilities = await resolveRunnerCapabilities({
    ownerId,
    workspaceId: ownerId,
    unattended: permissions,
  });
  const check = async (tx?: Queryable) => {
    await authorize(tx);
    if (interactive && !(await courseTaskScriptedAllowed(meta))) refuse();
    if (image && !(await courseTaskMediaAllowed(meta, 'image'))) refuse();
    if (tts && !(await courseTaskMediaAllowed(meta, 'tts'))) refuse();
    if (tx) await mutationFence(tx);
  };
  const assets = new Map<string, string>();
  // A takeover can reuse only allocations committed to this course. Pending
  // ids are handed to this lease by the allocator, never by model arguments.
  const db = await getSessionMaterialQueryable();
  const { rows } = await db.query<{ id: string; kind: string }>(
    `SELECT e.id, e.meta->>'kind' AS kind FROM document_asset_refs r
     JOIN asset_entries e ON e.id = r.asset_id
     WHERE r.stage_id = $1 AND e.meta->>'stageId' = $1 AND e.principal = $2
       AND e.committed_at IS NOT NULL AND r.scope = 'scene'`,
    [stageId, assetPrincipalForOwner(ownerId).key],
  );
  for (const row of rows) assets.set(row.id, row.kind);

  // Check final values, including references assembled by JSON Pointer edits.
  // The regular tools own page validation. Scripts require isolated playback.
  function references(value: unknown, htmlOwner?: unknown, inWidgetConfig = false) {
    if (typeof value === 'string') {
      if (
        (inWidgetConfig && /^\s*\/\/\S/.test(value)) ||
        // A comparison like "x<a and y>b" has no link or event attributes.
        // Quoted attributes may themselves contain angle brackets.
        (/<a(?=[\s/>])/i.test(value) && /\b(?:href|on[a-z]+)\s*=/i.test(value)) ||
        /<(?:img|iframe|script|audio|video|object|embed|link|style)(?=[\s/>])/i.test(value) ||
        /\bast_[a-z0-9]+|(?:https?:\/\/|data:[^,\s]*,|blob:|file:\/|javascript:)|\/api\/|\burl\s*\(|!\[.*?\]\(/i.test(
          value,
        )
      )
        refuse();
      return;
    }
    if (!value || typeof value !== 'object') return;
    const type = (value as { type?: unknown }).type;
    for (const [key, child] of Object.entries(value)) {
      if (value === htmlOwner && key === 'html' && typeof child === 'string') {
        if (
          !interactive ||
          /\bast_[a-z0-9]+|\/api\//i.test(child) ||
          collectAssetRefs(child, { includeRelative: true }).length
        )
          refuse();
        continue;
      }
      if (key === 'src' && type === 'image' && image && assets.get(child) === 'image') continue;
      if (key === 'audioId' && type === 'speech' && tts && assets.get(child) === 'audio') continue;
      if (key === 'url' && child === '') continue;
      // Widget settings are structured data. Check their nested references below.
      if (
        key === 'widgetConfig' &&
        (value !== htmlOwner || !child || typeof child !== 'object' || Array.isArray(child))
      )
        refuse();
      if (
        [
          'pattern',
          'pointImages',
          'src',
          'href',
          'url',
          'link',
          'mediaRef',
          'poster',
          'audioId',
          'audioUrl',
          'stageId',
          'courseId',
          'sessionId',
          'projectV3',
          'videoManifest',
          'whiteboard',
          'script',
        ].includes(key)
      )
        refuse();
      references(child, htmlOwner, inWidgetConfig || key === 'widgetConfig');
    }
  }
  function inspect(scene: Scene) {
    const { stageId: target, ...page } = scene;
    if (
      target !== stageId ||
      scene.type === 'pbl' ||
      (scene.type === 'interactive' && !interactive)
    )
      refuse();
    references(page, scene.type === 'interactive' ? scene.content : undefined);
  }
  function inspectDocument(doc: CourseDocument) {
    if (doc.stage.id !== stageId) refuse();
    references(doc.stage);
    references(doc.outline);
    doc.scenes.forEach(inspect);
  }
  async function access(target: string) {
    if (target !== stageId) refuse();
    await check();
  }
  const documents = await getOwnerScopedDocumentStore(ownerId, check);
  const store: Pick<
    Required<CourseStore>,
    'loadDocument' | 'changeDocument' | 'mutateScene' | 'renameStage'
  > = {
    async loadDocument(target) {
      await access(target);
      const doc = await documents.loadDocument(target);
      if (!doc) refuse();
      inspectDocument(doc);
      return doc;
    },
    async renameStage(target, patch) {
      await access(target);
      references(patch);
      return documents.renameStage(target, patch);
    },
    async changeDocument(target, change) {
      await access(target);
      return documents.changeDocument(target, (doc) => {
        inspectDocument(doc);
        const next = change(doc);
        if (next) inspectDocument(next);
        return next;
      });
    },
    async mutateScene(target, id, mutate, after, options) {
      await access(target);
      return documents.mutateScene(
        target,
        id,
        (current) => {
          if (current) inspect(current);
          const next = mutate(current);
          if (next) inspect(next);
          return next;
        },
        after,
        options,
      );
    },
  };
  // Check the persisted resources before a replacement worker replays history.
  if (meta.claimReason === 'orphaned') await store.loadDocument(stageId);

  /** What keeps the saved pages from being a playable course, as the agent can fix them. */
  async function validationIssues(): Promise<string[]> {
    const doc = await store.loadDocument(stageId);
    if (!doc) return ['the course could not be read'];
    const pages = doc.scenes;
    const issues: string[] = [];
    if (pages.length === 0) issues.push('the course has no pages yet');
    const seen = new Set<string>();
    const labels = pages.map((page, index) => {
      const title = typeof page.title === 'string' ? page.title.trim().slice(0, 60) : '';
      return `page ${index + 1}${title ? ` (${title})` : ''}`;
    });
    pages.forEach((page, index) => {
      const label = labels[index]!;
      if (seen.has(page.id)) issues.push(`${label}: duplicate page id ${page.id}`);
      seen.add(page.id);
      const checked = validateAppScene(page);
      if (!checked.valid) {
        for (const error of checked.errors) issues.push(`${label}: ${error.path} ${error.message}`);
        return;
      }
      if ((page.content as { type?: unknown })?.type !== page.type) {
        issues.push(`${label}: content type does not match the page type`);
        return;
      }
      if (page.type === 'quiz') {
        for (const gap of pageContentGaps(page)) issues.push(`${label}: ${gap}`);
      } else if (page.type === 'interactive') {
        if (!interactive) issues.push(`${label}: interactive pages are not allowed`);
        else if (
          (page.content as { url?: unknown }).url ||
          !String((page.content as { html?: unknown }).html ?? '').trim()
        )
          issues.push(`${label}: an interactive page needs self-contained html and no url`);
        else {
          const html = String((page.content as { html?: unknown }).html);
          const htmlIssue = interactiveHtmlIssue(html);
          if (htmlIssue) issues.push(`${label}: ${htmlIssue}`);
        }
      } else if (page.type !== 'slide') {
        issues.push(`${label}: page type ${page.type} is not supported`);
      }
    });
    const { rows } = await db.query<{
      scene_id: string;
      asset_id: string;
      mime: string;
      kind: string;
      valid: boolean;
    }>(
      `SELECT r.scene_id, r.asset_id, e.mime, e.meta->>'kind' AS kind,
         (r.scope = 'scene' AND e.principal = $2 AND e.committed_at IS NOT NULL
           AND e.meta->>'stageId' = $1) AS valid
         FROM document_asset_refs r JOIN asset_entries e ON e.id = r.asset_id
         WHERE r.stage_id = $1`,
      [stageId, assetPrincipalForOwner(ownerId).key],
    );
    const refs = new Map(rows.map((row) => [`${row.scene_id}:${row.asset_id}`, row]));
    const expected = new Set<string>();
    pages.forEach((page, index) => {
      const label = labels[index]!;
      const actions: NonNullable<Scene['actions']> = Array.isArray(page.actions)
        ? page.actions.filter(
            (action): action is NonNullable<Scene['actions']>[number] =>
              typeof action === 'object' && action !== null,
          )
        : [];
      let entries: ReturnType<typeof enumerateAssetManifest>['entries'] = [];
      try {
        entries = enumerateAssetManifest({
          stage: {},
          scenes: [page],
        } as AssetManifestDocument).entries;
      } catch {
        issues.push(`${label}: the page contains parts that cannot be read`);
      }
      for (const { ref, kind } of entries) {
        const key = `${page.id}:${ref}`;
        const asset = refs.get(key);
        if (kind !== 'image' && kind !== 'audio') {
          issues.push(`${label}: ${kind} media is not supported`);
          continue;
        }
        if (kind === 'audio' && !actions.some((a) => a.type === 'speech' && a.audioId === ref))
          issues.push(`${label}: audio ${ref} is not used by a speech line`);
        if (
          !asset?.valid ||
          asset.kind !== kind ||
          !PLAYABLE_MIME.test(asset.mime ?? '') ||
          !String(asset.mime ?? '').startsWith(kind + '/')
        )
          issues.push(`${label}: ${kind} ${ref} is not a saved asset of this course`);
        expected.add(key);
      }
      for (const action of actions) {
        if (action.type !== 'speech' || action.audioId === undefined) continue;
        const key = `${page.id}:${action.audioId}`;
        if (
          !action.audioId ||
          action.audioInvalidated ||
          !expected.has(key) ||
          refs.get(key)?.kind !== 'audio'
        )
          issues.push(`${label}: a speech line points at an audio asset that does not exist`);
      }
    });
    return issues;
  }

  return {
    capabilities,
    permissions,
    check,
    store: store as CourseStore,
    allowed: (name: string) => allowed.has(name),
    async beforeTool(name: string, args: Record<string, unknown>) {
      if (
        !allowed.has(name) ||
        (name !== 'read' && args.stageId !== stageId) ||
        (name === 'edit_deck' && args.type === 'pbl')
      )
        refuse();
      await check();
    },
    guardRuntime(
      client: InteractiveRuntimeClient | undefined,
    ): InteractiveRuntimeClient | undefined {
      return (
        client &&
        (async (scene, stage, signal) => {
          await access(stage.id);
          inspect(scene);
          return client(scene, stage, signal);
        })
      );
    },
    media(kind: 'image' | 'audio') {
      return {
        fence: check,
        afterPut: async (tx: Queryable, id: string) => {
          await check(tx);
          assets.set(id, kind);
        },
      };
    },
    review: async () => {
      await check();
      const issues = await validationIssues();
      return { ok: issues.length === 0, issues };
    },
    maxValidationRounds: MAX_VALIDATION_ROUNDS,
    validationPrompt(issues: string[]) {
      return [
        COURSE_TASK_VALIDATION_MARKER,
        ...issues.slice(0, 40).map((issue) => `- ${issue}`),
        'Fix these problems with the course tools, then finish this turn. The course is submitted automatically once it passes the check.',
      ].join('\n');
    },
    async receipt() {
      const issues = await validationIssues();
      if (issues.length > 0) throw new CourseTaskError('COURSE_TASK_INCOMPLETE');
      const doc = await store.loadDocument(stageId);
      if (!doc) throw new CourseTaskError('COURSE_TASK_INCOMPLETE');
      // The owner store records completion on both the outline and stage metadata.
      await documents.editDocument(stageId, {
        scenes: [],
        moved: [],
        removed: [],
        outline: { generationComplete: true },
      });
      const pages = doc.scenes;
      const lines = pages
        .flatMap((page) => page.actions ?? [])
        .filter((action) => action.type === 'speech');
      const images = new Set(
        enumerateAssetManifest(doc)
          .entries.filter((e) => e.kind === 'image')
          .map((e) => e.ref),
      );
      return {
        total: pages.length,
        summary: {
          slides: pages.filter((p) => p.type === 'slide').length,
          quizzes: pages.filter((p) => p.type === 'quiz').length,
          interactive: pages.filter((p) => p.type === 'interactive').length,
          images: images.size,
          speech: lines.length,
          voiced: lines.filter((line) => line.audioId).length,
          imageEnabled: capabilities.isAvailable('image'),
          ttsEnabled: capabilities.isAvailable('tts'),
        },
      };
    },
  };
}
