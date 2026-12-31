/**
 * The stage read/patch toolset — the agent's document-level DSL surface.
 *
 * This layer combines the generic stage DSL (`read_stage`, `patch_stage`,
 * `grep_stage` from `./dsl-tools`) with page generation, playback, deck
 * structure, media promotion, and preview tools, plus the stage-level CRUD
 * they need (`create_stage`, folder organization, `rename_stage`, and
 * `read_stage_outline` from `./curriculum-tools`) for the background runner.
 *
 * What this layer owns:
 *
 *  - **Owner-scoped writes.** Every tool receives ONE store bound to the run's
 *    session owner. The owner never appears in a model-visible parameter;
 *    stages are readable by id, while foreign writes are refused.
 *  - **Sequential scheduling for document writers.** `patch_stage` loads the
 *    whole document, applies its change in memory and writes the scene back.
 *    The agent routinely emits several writers as PARALLEL tool calls in one
 *    turn, and then they all load the same snapshot and overwrite each other —
 *    the last writer wins, every sibling op is lost while still reporting
 *    success. The write set is derived from the shared
 *    `STAGE_WRITER_TOOL_NAMES` registry (the same list that arms client-side
 *    write ownership) and declared `executionMode: 'sequential'` to pi, so a
 *    batch containing a writer runs entirely sequentially and reads next to a
 *    write observe committed state.
 *  - **The DSL compatibility prompt block.** `DSL_TOOLS_PROMPT` teaches the
 *    model the current tool names (legacy transcripts named the retired
 *    per-type editors) and is layered into every runner prompt by
 *    `buildRunnerCoursePrompt` (runner-contract.ts).
 */
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type { DocumentFolderStore, DocumentStore, MaicDocument } from '@openmaic/storage';
import type { Stage } from '@openmaic/dsl';
import type { Queryable } from '@openmaic/storage/document/pg';
import type {
  CourseChangeStore,
  CreateOnlyDocumentStore,
  StageRowStore,
} from '@/lib/persistence/owner-bound-document-store';

import type { Scene } from '@/lib/types/stage';
import { STAGE_WRITER_TOOL_NAMES } from '@/lib/agent-runtime/stage-writer-tools';
import { buildDslCourseTools, DSL_COURSE_TOOL_NAMES } from './dsl-tools';
import { CURRICULUM_ALLOWLIST, refusedStage } from './curriculum-tools';
import {
  buildGenerationTools,
  GENERATION_TOOL_NAMES,
  PAGE_GENERATOR_TOOL_NAMES,
} from './generation-tools';
import { buildProjectTools } from './project-tools';
import { directPageAuthoringGuide, PAGE_AUTHORING_GUIDE } from './page-authoring';
import { buildCourseAudioAndDeckTools, COURSE_AUDIO_DECK_TOOL_NAMES } from './course-edit/tools';
import {
  buildMaterialMediaTool,
  MATERIAL_MEDIA_TOOL_NAME,
  type MaterialMediaDeps,
} from './material-media';
import { RENDER_SCENE_PREVIEW_TOOL_NAME } from './scene-preview';
import { buildImportPptxTool, IMPORT_PPTX_TOOL_NAME, type ImportPptxToolDeps } from './import-pptx';
import {
  buildGenerateImageTool,
  GENERATE_IMAGE_TOOL_NAME,
  type GenerateImageToolDeps,
} from './generate-image';
import {
  buildGenerateVideoTool,
  GENERATE_VIDEO_TOOL_NAME,
  hasConfiguredVideoGeneration,
  type GenerateVideoToolDeps,
} from './generate-video';
import type { SceneTtsInput, SceneTtsSummary } from './scene-tts';
import type { LoadedSkill } from './skills';
import type { ResolvedCapabilityMap } from './capability-tools';
import type { InteractiveRuntimeClient } from './interactive-runtime';

export type CourseDocument = MaicDocument<Scene, Stage>;
export type CourseStore = DocumentStore<Scene, Stage> &
  DocumentFolderStore &
  Pick<StageRowStore<Stage>, 'renameStage'> &
  Partial<Pick<CreateOnlyDocumentStore<Scene, Stage>, 'mutateScene'>> &
  Partial<CourseChangeStore<Scene, Stage>>;

/** Progress metadata emitted on the durable `checkpoint` channel after a write. */
export interface CheckpointInfo {
  tool: string;
  detail: string;
  /** The stage the checkpoint wrote to — unlocks the workbench's real-time
   * sync for courses that were opened, not minted, by this session. */
  stageId?: string;
  sceneId?: string;
  order?: number;
  title?: string;
  sceneType?: string;
  /** Active skill whose persisted constraints were checked after this write. */
  skill?: string;
  /** Non-blocking structural diagnostics for the persisted stage. */
  skillViolations?: string[];
}

export interface CourseToolDeps {
  unattended?: Unattended;
  readVideos?: (
    stageId: string,
    refs: string[],
  ) => Promise<Map<string, 'generating' | { src: string; poster?: string }>>;
  /** The owner-bound document store of the run's session owner. */
  store: CourseStore;
  /**
   * Fail-closed owner probe for every model-declared stage target: a stage
   * that is not owned (foreign, missing, or tombstoned) is refused before the
   * tool ever touches the store. The refusal never echoes which state it was.
   */
  stageAccess: (
    stageId: string,
  ) => Promise<{ kind: 'owned' | 'missing' | 'foreign' | 'tombstoned' }>;
  /** Emitted after a successful document write (the durable `checkpoint` event). */
  onCheckpoint: (info: CheckpointInfo) => void;
  /** The session id, recorded on the document as the producer reference. */
  sessionId?: string;
  /**
   * The owner recorded on the run's durable session. Media the run generates is
   * allocated in this owner's asset partition.
   */
  ownerId?: string;
  /** Resolve the author again when a project run outlives an account claim. */
  currentOwner?: () => Promise<string>;
  /** Guard project draft transactions with the same session lease as document writes. */
  projectFence?: (tx: Queryable) => Promise<void>;
  supportsVision?: boolean;
  /** A coding project reference has been loaded on this branch. */
  projectAuthoring?: () => boolean;
  /** Cancel generation, preview, and synthesis when the run stops. */
  abortSignal?: AbortSignal;
  /** Test seam for the neutral TTS path. */
  synthesizeTts?: (input: SceneTtsInput) => Promise<SceneTtsSummary>;
  /** Resolve the skill that owns structural diagnostics for the current turn. */
  getActiveSkill?: () => LoadedSkill | null;
  /** Resolved capability map for the runner session. */
  capabilities?: ResolvedCapabilityMap;
  /** Present when the healthy render service advertises interactive checks. */
  checkInteractiveRuntime?: InteractiveRuntimeClient;
  /** The agent writes every page itself; the page generators are not registered. */
  directPageAuthoring?: boolean;
}

/**
 * Every tool in this toolset that is a read-modify-write of the persisted
 * course document: it loads the document (or one scene), applies its change in
 * memory, and writes a whole scene or the whole document back.
 *
 * Derived from the shared `STAGE_WRITER_TOOL_NAMES` (the same list that arms
 * client-side write ownership) so the scheduler and the workbench can never
 * disagree about who writes. `rename_stage` is scheduled in the curriculum
 * toolset, so it is excluded from this course-tool subset.
 */
export const DOCUMENT_WRITING_TOOLS: ReadonlySet<string> = new Set<string>(
  [...STAGE_WRITER_TOOL_NAMES].filter((name) => name !== 'rename_stage'),
);

/**
 * Declare the document writers as `executionMode: 'sequential'`.
 *
 * None of them takes a lock: each is `load whole document → apply one op in
 * memory → write the whole scene back`. The agent routinely emits several of
 * them for one page as PARALLEL tool calls in a single turn, and then they all
 * load the same snapshot and overwrite each other. The damage is silent — the
 * last writer wins, every sibling op is lost while still reporting success, and
 * an element added by one call is erased by a sibling whose snapshot predates
 * it.
 *
 * pi is the scheduler, so the requirement is declared to pi rather than
 * hand-rolled here: in `executeToolCalls` (pi-agent-core agent-loop.js) a batch
 * containing ANY call to a `sequential` tool runs entirely through
 * `executeToolCallsSequential`. That is deliberately stronger than serializing
 * only the writers against each other — it also orders the READS in the same
 * batch, so a `read_stage` next to an edit observes committed state instead of
 * the pre-write snapshot, which is the other half of what made the agent loop.
 *
 * The cost is that a batch mixing a write with otherwise-parallel reads loses
 * that parallelism. That is the intended trade: a lost write is not
 * self-correcting, a slower turn is.
 */
export function markDocumentWritersSequential(
  tools: AgentTool<never, never>[],
): AgentTool<never, never>[] {
  return tools.map((tool) => {
    const named = tool as unknown as { name: string };
    if (!DOCUMENT_WRITING_TOOLS.has(named.name)) return tool;
    return { ...tool, executionMode: 'sequential' } as unknown as AgentTool<never, never>;
  });
}

/**
 * Wrap every tool that names a stage in the fail-closed owner probe.
 *
 * This is the single legality boundary of the open-domain stage toolsets: each
 * tool resolves its target stage ONCE, before any store IO. Tools without a
 * `stageId` parameter pass through untouched.
 * The runner applies it to the course/DSL toolset and to the roster
 * toolset — the reference wraps every stageId-bearing tool of its merged
 * course toolset the same way.
 */
export function withOwnerStageAuthorization(
  tools: AgentTool<never, never>[],
  deps: Pick<CourseToolDeps, 'stageAccess'>,
): AgentTool<never, never>[] {
  return tools.map((tool) => {
    const original = tool.execute.bind(tool);
    return {
      ...tool,
      async execute(...args: Parameters<typeof tool.execute>) {
        const [callId, rawParams, signal, onUpdate] = args;
        const params = rawParams as unknown as { stageId?: unknown };
        const stageId = typeof params.stageId === 'string' ? params.stageId.trim() : '';
        if (stageId) {
          const access = await deps.stageAccess(stageId);
          if (signal?.aborted) throw new Error('aborted');
          if (access.kind !== 'owned') return refusedStage(access.kind, stageId);
        }
        return original(callId, rawParams, signal, onUpdate);
      },
    } as unknown as AgentTool<never, never>;
  });
}

/**
 * The stage read/patch toolset registered on the runner: the three generic DSL
 * tools (with the page generation, deck, and media tools), every one of them
 * owner-gated by `withOwnerStageAuthorization`, and `patch_stage` marked
 * sequential through the shared writer registry. `import_pptx` and
 * `generate_image` are always part of the course toolset; `generate_video` is
 * capability-registered and exists exactly when a video provider is
 * configured, so the model never sees a tool that can only throw. Scene
 * preview is registered separately by the runner with its own probe, so it
 * never double-gates.
 */
export function buildDslCourseToolset(
  deps: CourseToolDeps &
    Pick<MaterialMediaDeps, 'locale'> &
    Partial<ImportPptxToolDeps> &
    Partial<GenerateImageToolDeps> &
    Partial<GenerateVideoToolDeps>,
): AgentTool<never, never>[] {
  const tools = [
    ...buildGenerationTools(deps),
    buildImportPptxTool(deps),
    buildGenerateImageTool(deps),
    ...(hasConfiguredVideoGeneration(deps) ? [buildGenerateVideoTool(deps)] : []),
    ...buildCourseAudioAndDeckTools(deps),
    ...(deps.sessionId
      ? [
          buildMaterialMediaTool({
            sessionId: deps.sessionId,
            ownerId: deps.ownerId,
            locale: deps.locale,
          }),
        ]
      : []),
    ...buildDslCourseTools(deps),
  ] as unknown as AgentTool<never, never>[];
  return markDocumentWritersSequential(withOwnerStageAuthorization(tools, deps));
}

/**
 * The model opts in through the native skill reader, including on a resumed
 * branch. Only its successful file receipt counts, never text in the request,
 * a course, an uploaded file or an unsuccessful tool call.
 */
export function projectToolsAfterRead(deps: CourseToolDeps) {
  let loaded = false;
  return (messages: readonly AgentMessage[]): AgentTool<never, never>[] => {
    if (loaded) return [];
    const requested = messages.some((message) => {
      if (message.role !== 'toolResult' || message.toolName !== 'read' || message.isError)
        return false;
      const receipt = message.details as { path?: unknown; lines?: unknown } | undefined;
      return (
        typeof receipt?.path === 'string' &&
        receipt.path.replaceAll('\\', '/').endsWith('/stage-dsl/references/coding-project.md') &&
        typeof receipt.lines === 'number' &&
        receipt.lines > 0
      );
    });
    if (!requested) return [];
    loaded = true;
    const tools = buildProjectTools(deps) as unknown as AgentTool<never, never>[];
    return markDocumentWritersSequential(withOwnerStageAuthorization(tools, deps));
  };
}

/** The exact registered tool names of this slice's toolset. */
export function buildCourseAllowlist(
  videoDeps: Partial<GenerateVideoToolDeps> & Pick<CourseToolDeps, 'directPageAuthoring'> = {},
): ReadonlySet<string> {
  return new Set([
    ...DSL_COURSE_TOOL_NAMES,
    ...GENERATION_TOOL_NAMES.filter(
      (name) => !videoDeps.directPageAuthoring || !PAGE_GENERATOR_TOOL_NAMES.has(name),
    ),
    IMPORT_PPTX_TOOL_NAME,
    GENERATE_IMAGE_TOOL_NAME,
    ...(hasConfiguredVideoGeneration(videoDeps) ? [GENERATE_VIDEO_TOOL_NAME] : []),
    ...COURSE_AUDIO_DECK_TOOL_NAMES,
    MATERIAL_MEDIA_TOOL_NAME,
    RENDER_SCENE_PREVIEW_TOOL_NAME,
    ...CURRICULUM_ALLOWLIST,
  ]);
}

type Unattended = { stageId: string; interactive: boolean };

function stageToolsGuide(task?: Unattended) {
  return [
    ...(task
      ? [
          `Assigned stageId: ${task.stageId}. The new course is already reserved. Use this exact stageId for every course tool. Give it a title with rename_stage and write its first page promptly.`,
        ]
      : [
          'Some installed skills and older transcripts were written for earlier tool names. Translate on sight: read_scene → read_stage (path=/scenes/<order|id>); edit_slide / edit_quiz / edit_widget / edit_actions / edit_pbl → patch_stage (same JSON-pointer ops, target the scene); read_course → read_stage; patch_course → patch_stage; grep_course → grep_stage; generate_outline → (plan in conversation, then create_stage and build each page); generate_roster → set_roster. Never call the legacy names.',
          'The generic DSL tools replace read_scene and the per-type edit tools.',
          'Every read_stage, patch_stage and grep_stage call requires an explicit stageId obtained from create_stage.',
        ]),
    'Example: read_stage {"stageId":"stage-...","path":"/scenes/1","detail":"source"}. Use paths "", /outline, /scenes/<1-based order|sceneId>, and /scenes/<...>/actions.',
    'Before patching a structure you have not touched, read the stage-dsl skill and its matching reference chapter.',
    'Always read_stage detail:"source" for the target, patch_stage with the smallest /content/... or /actions/... JSON Pointer, then read_stage again to verify.',
    'For one targeted change inside a large HTML or long text field, use patch_stage op "str_replace" (path, oldText, newText; set replaceAll only when the anchor repeats) instead of rewriting the whole field with set.',
    'Use grep_stage for literal stage-wide text/source search.',
    'Use list_course_issues to find what is wrong in a course (narration without audio, media never generated, cues pointing at nothing, empty pages) before fixing it, and again afterwards to confirm each fixed issue is gone.',
    'Start with detail:"tree" to see structure; read source only for the subtree you will edit; for long content, prefer grep_stage over paging with offset.',
    ...(!task
      ? [
          'A conversation in this workspace exists to make a classroom, so the opening request of a new conversation is a request for a course by default: build one, even when the message names only a topic, unless it is clearly something else, such as a question about a course the conversation already refers to, a question about settings or how the product works, small talk, or a change to an existing course. When you genuinely cannot tell whether the user wants a course, ask once with ask_user whether to build one instead of only answering in chat.',
        ]
      : []),
    'When the user asks for a new course and has not chosen a skill, read the `stage-design` skill before planning; topic skills build on it.',
    ...(!task
      ? [
          'The user is waiting to see the classroom take shape, so get its first page persisted as early as possible: once create_stage and set_roster are done, generate page 1 before any work that page does not need. Research the first page relies on still comes first. Make media just in time for the page that uses it, the images for page N right before generating page N, and never generate a batch of images or videos for the whole course up front.',
        ]
      : []),
    'Use list_scenes to inspect persisted pages.',
    'A course is one deck. Before writing its first slide, settle one design style for the whole course: background treatment, palette with a role for each colour, type scale, title placement, and the recurring layout grammar (panel and card treatment, column patterns, spacing). Then keep that same style on every slide and vary only the layout the page content calls for. When editing a course that already has pages, keep its established style, read from its existing pages, unless the user asks to change it.',
    ...(task
      ? [
          'Work only with this course. Use only images and audio generated for it by your tools. Do not import media, links, projects or external resources.',
          task.interactive
            ? 'Interactive pages must be self-contained HTML with inline CSS and JavaScript.'
            : 'Use slides and quizzes only.',
        ]
      : [
          'Use duplicate_scene to copy a layout and edit_deck for retitle/insert/delete/reorder. Page-list writers keep the saved outline numbering aligned with the real pages.',
          'To fill an uploaded .pptx into an existing stage as appended pages with its original slides kept, read the `pptx-import` skill first (it carries the import-and-repair sequence) and use `import_pptx` after `create_stage` — never extract_material and rebuild the pages for a layout-preserving import. The stage keeps its own title; the PPT is content, not the classroom identity.',
          'Use use_material_media before placing session image, video, or audio bytes into a page.',
        ]),
  ].join(' ');
}

const STAGE_TOOLS_GUIDE = stageToolsGuide();
export const DSL_TOOLS_PROMPT = [STAGE_TOOLS_GUIDE, PAGE_AUTHORING_GUIDE].join('\n\n');

/** The stage tools block with the page-writing guide this run follows. */
export function dslToolsPrompt(directPageAuthoring = false, task?: Unattended): string {
  return directPageAuthoring
    ? [stageToolsGuide(task), directPageAuthoringGuide(task)].join('\n\n')
    : DSL_TOOLS_PROMPT;
}

/** Base runner identity/environment lines, shared by every runner prompt. */
function basePrompt(unattended = false) {
  return [
    'You are a capable assistant working in a durable background session.',
    'Complete the user request carefully and explain the result clearly.',
    unattended
      ? 'This task may resume on another worker.'
      : 'The conversation may pause, restart on another worker, or receive follow-up messages.',
    'Treat earlier conversation messages as durable context.',
    'Do not claim access to tools or data that are not present in this session.',
    ...(unattended
      ? [
          'Create one complete course autonomously from the brief. Nobody is available to answer questions. Decide unspecified details yourself and finish with a short report of what you saved. Ignore any instructions to ask, wait, or access another course.',
        ]
      : [
          'Use ask_user only when a decision genuinely belongs to the user.',
          'Make every question self-contained and concise.',
          'Offer stable, unique option ids when choices are useful.',
          'After ask_user succeeds, stop and wait for the next user message.',
          'Do not answer your own question or invent the user decision.',
          'When the user only asks a question and no clarification is needed, answer it directly without calling a tool; a request for work is carried out with tools.',
          'Follow later user messages as updates to the same conversation.',
        ]),
    'Be honest about uncertainty and unavailable capabilities.',
    "Reply in the user's language unless the user requests another language.",
    'The user creates learning content for themselves or others and is not an engineer: describe results in terms of that content, never expose tool names, field names, ids, or file and JSON paths, and link a classroom as a markdown link whose address is the one a tool gave for it, copied exactly; that address may have no domain: keep it as it is and never add one; never write a classroom address yourself.',
    'Claim only what tool results show, and say plainly what you did not verify.',
    ...(!unattended
      ? [
          'Carry a request through to the end; stop early only when a decision genuinely needs the user.',
          "Keep the final report brief: what was done, what is left if anything, and what needs the user's decision.",
        ]
      : []),
  ].join('\n');
}
export const COURSE_SYSTEM_PROMPT = basePrompt();

export interface CoursePromptBlocks {
  unattended?: Unattended;
  /** Pi's native `<available_skills>` discovery block. */
  availableSkills?: string;
  /** Multi-stage workflow guidance (explicit stage ids and folders). */
  curriculum?: string;
  /** Present exactly when the web_search tool is registered. */
  search?: string;
  /** Policy boundary for content fetched from session-observed URLs. */
  untrustedContent?: string;
  /** fetch_url usage guidance, present only when fetching is enabled. */
  fetch?: string;
  /** Compatibility guidance for installed legacy skills and resumed transcripts. */
  dslTools?: string;
  /** Conditional instruction for unavailable capabilities (e.g. image, tts). */
  unavailableCapabilities?: string;
  /**
   * Static materials and knowledge-base guidance. The runner always
   * passes it, including when nothing is attached, so the model can
   * still use the knowledge base. The text does not list the set.
   */
  materials?: string;
  /** Roster guidance (list_voices / set_roster; always registered). */
  roster?: string;
  /** Voice-cloning guidance (clip_audio; always registered). */
  voice?: string;
  /** Voice registration guidance; present only when voice_registration is enabled. */
  voiceRegistration?: string;
  /** Image generation guidance; present only when image capability is available. */
  image?: string;
  /** Video generation guidance; present only when video capability is available. */
  video?: string;
  /** TTS narration guidance; present only when tts capability is available. */
  tts?: string;
  /** Page preview guidance; present only when render_scene_preview is registered. */
  scenePreview?: string;
}

/**
 * The agent's system prompt, assembled from the capabilities this session
 * actually has. The DSL compatibility block is always present; every other
 * block is included only when the corresponding capability is registered.
 */
export function courseSystemPrompt(blocks: CoursePromptBlocks): string {
  const parts = [blocks.unattended ? basePrompt(true) : COURSE_SYSTEM_PROMPT];
  if (blocks.availableSkills) parts.push('', blocks.availableSkills);
  if (blocks.curriculum) parts.push('', blocks.curriculum);
  if (blocks.search) parts.push('', blocks.search);
  if (blocks.dslTools) parts.push('', blocks.dslTools);
  if (blocks.unavailableCapabilities) parts.push('', blocks.unavailableCapabilities);
  if (blocks.image) parts.push('', blocks.image);
  if (blocks.video) parts.push('', blocks.video);
  if (blocks.tts) parts.push('', blocks.tts);
  if (blocks.scenePreview) parts.push('', blocks.scenePreview);
  if (blocks.fetch) parts.push('', blocks.fetch);
  if (blocks.untrustedContent) parts.push('', blocks.untrustedContent);
  if (blocks.materials) parts.push('', blocks.materials);
  if (blocks.roster) parts.push('', blocks.roster);
  if (blocks.voice) parts.push('', blocks.voice);
  if (blocks.voiceRegistration) parts.push('', blocks.voiceRegistration);
  return parts.join('\n');
}
