import { describe, expect, it } from 'vitest';

import {
  isSkillLoadTool,
  isWorkbenchToolFailed,
  presentTool,
} from '@/components/workbench/chat/tool-presentation';
import { GENERATION_TOOL_NAMES } from '@/lib/server/agent-runtime/generation-tools';
import { PROJECT_TOOL_NAMES } from '@/lib/server/agent-runtime/project-tools';
import { DSL_COURSE_TOOL_NAMES } from '@/lib/server/agent-runtime/dsl-tools';
import { COURSE_AUDIO_DECK_TOOL_NAMES } from '@/lib/server/agent-runtime/course-edit/tools';
import { MATERIAL_MEDIA_TOOL_NAME } from '@/lib/server/agent-runtime/material-media';
import { CURRICULUM_ALLOWLIST } from '@/lib/server/agent-runtime/curriculum-tools';
import { MATERIAL_TOOL_NAMES } from '@/lib/server/agent-runtime/material-tools';
import { MATERIAL_LIBRARY_TOOL_NAMES } from '@/lib/server/agent-runtime/material-library-tools';
import { ROSTER_TOOL_NAMES } from '@/lib/server/agent-runtime/roster-tools';
import { VOICE_CLONE_TOOL_NAMES } from '@/lib/server/agent-runtime/voice-clone-tools';
import { RENDER_SCENE_PREVIEW_TOOL_NAME } from '@/lib/server/agent-runtime/scene-preview';
import { SKILL_EDIT_TOOL_NAMES } from '@/lib/server/agent-runtime/skill-edit-tools';
import { GENERATE_IMAGE_TOOL_NAME } from '@/lib/server/agent-runtime/generate-image';
import { GENERATE_VIDEO_TOOL_NAME } from '@/lib/server/agent-runtime/generate-video';
import { IMPORT_PPTX_TOOL_NAME } from '@/lib/server/agent-runtime/import-pptx';
import { PERSONAL_HISTORY_TOOL_NAMES } from '@/lib/server/agent-runtime/personal-history-tools';
import {
  createWorkbenchTranslator,
  defaultWorkbenchTranslator as translate,
} from '@/lib/i18n/workbench';
import { supportedLocales } from '@/lib/i18n/locales';
import type { ChatNode } from '@/lib/workbench/session-store';

function toolNode(overrides: Partial<ChatNode> = {}): ChatNode {
  return {
    key: 't1',
    kind: 'tool',
    text: '',
    toolCallId: 'call-1',
    toolName: 'read',
    toolArgs: {},
    toolState: 'done',
    ...overrides,
  } as ChatNode;
}

describe('pi read', () => {
  it('shows a SKILL.md read as loading that skill', () => {
    const presentation = presentTool(
      toolNode({
        toolArgs: { path: '/app/skills/agent-runtime/deep-interactive/SKILL.md' },
      }),
    );
    expect(presentation.label).toBe('加载 skill');
    expect(presentation.subject).toBe('deep-interactive');
    expect(presentation.hidePayload).toBe(true);
    expect(
      isSkillLoadTool(
        toolNode({
          toolArgs: { path: '/app/skills/agent-runtime/deep-interactive/SKILL.md' },
        }),
      ),
    ).toBe(true);
  });

  it('never invents a no-match skill decision', () => {
    const presentation = presentTool(toolNode({ toolArgs: { path: '/app/skills/reference.md' } }));
    expect(presentation.label).toBe('读取文件');
    expect(presentation.label).not.toContain('无匹配');
  });
});

describe('generic typed tool presentation', () => {
  it('shows a create_skill receipt as a normally expandable tool call', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'create_skill',
        toolArgs: { instructions: 'private raw prompt', name: 'my-review' },
        toolDetails: {
          skillId: 'usk_1',
          name: 'my-review',
          title: '复盘方法',
          description: '用于结构化复盘',
          content: '# 复盘\n\n完整步骤',
          source: 'user',
        },
      }),
    );
    expect(presentation).toMatchObject({
      label: '已保存 Skill',
      subject: '复盘方法 /my-review · 用于结构化复盘',
      expandedResultText: '# 复盘\n\n完整步骤',
    });
    expect(presentation.hidePayload).toBeUndefined();
    expect(presentation.chips).toContainEqual({ label: '可在新会话调用', tone: 'accent' });
  });

  it('keeps running and failed create_skill input out of the result section', () => {
    for (const toolState of ['running', 'failed'] as const) {
      const presentation = presentTool(
        toolNode({
          toolName: 'create_skill',
          toolState,
          toolArgs: { instructions: '# 尚未保存', name: 'my-review' },
          toolResultText: toolState === 'failed' ? '重名不会覆盖' : undefined,
        }),
      );
      expect(presentation.expandedResultText).toBeUndefined();
    }
  });

  it('shows the tool name and salient query without a dedicated rule', () => {
    // A tool no rule table knows about — the fallback still says WHAT it acted
    // on. Every tool the runner actually registers has a Chinese row (see the
    // reconciliation test below), so this shape is only ever reached by a tool
    // that shipped ahead of its label.
    const presentation = presentTool(
      toolNode({ toolName: 'appraise_widget', toolArgs: { url: 'https://example.com/paper' } }),
    );
    expect(presentation.label).toBe('appraise_widget');
    expect(presentation.subject).toBe('https://example.com/paper');
  });
});

describe('material tool presentation', () => {
  it.each([
    ['list_materials', '检查材料'],
    ['read_material', '读取材料'],
    ['use_material_media', '复用媒体素材'],
    ['search_material', '搜索材料'],
  ])('shows %s as a quiet human-labelled card', (toolName, label) => {
    const presentation = presentTool(
      toolNode({
        toolName,
        toolArgs: { materialId: 'mat_private_wire_id' },
        toolResultText: '{"materialId":"mat_private_wire_id"}',
      }),
    );
    expect(presentation).toMatchObject({ label, hidePayload: true });
    expect(JSON.stringify(presentation)).not.toContain('mat_private_wire_id');
  });

  it('labels pooled images without exposing their ids', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'read_material',
        toolArgs: { materialId: 'ast_private' },
        toolState: 'failed',
      }),
    );
    expect(presentation).toMatchObject({
      label: translate('workbench.tool.label.viewImage'),
      errorText: translate('workbench.tool.error.viewImage'),
      hidePayload: true,
    });
    expect(JSON.stringify(presentation)).not.toContain('ast_private');
  });

  // #1880: only the call itself failing is an error; a file that failed to
  // parse is part of a successful result.
  it('keeps a successful listing with a failed file a success, with no error text', () => {
    const node = toolNode({
      toolName: 'list_materials',
      toolState: 'done',
      toolDetails: {
        materials: [{ materialId: 'mat_private_wire_id', extraction: { status: 'failed' } }],
      },
    });
    expect(isWorkbenchToolFailed(node)).toBe(false);
    const presentation = presentTool(node);
    expect(presentation).toMatchObject({ label: '检查材料', hidePayload: true });
    expect(presentation.errorText).toBeUndefined();
  });

  it('says how many files a listing has, without the pictures taken out of them', () => {
    const chips = (toolDetails: Record<string, unknown>, toolArgs = {}) =>
      presentTool(
        toolNode({ toolName: 'list_materials', toolState: 'done', toolDetails, toolArgs }),
      ).chips.map((chip) => chip.label);
    const file = (materialId: string) => ({ materialId });
    const picture = { materialId: 'mat_p', derivedFrom: 'mat_a' };
    expect(chips({ materials: [file('mat_a'), file('mat_b'), picture] })).toEqual(['2 份材料']);
    expect(chips({ materials: [] })).toEqual(['0 份材料']);
    // One page of a longer listing.
    expect(chips({ materials: [file('mat_a')], nextBefore: 'mat_a' })).toEqual(['1+ 份材料']);
    // Only pictures are left for the next page, which then has no file to count.
    expect(chips({ materials: [file('mat_a'), picture], nextBefore: 'mat_p' })).toEqual([
      '1 份材料',
    ]);
    expect(chips({ materials: [picture] }, { before: 'mat_p' })).toEqual([]);
    // The knowledge base is listed by date: files may follow a picture.
    const library = { scope: 'library', nextBefore: 'mat_p' };
    expect(chips({ ...library, materials: [file('mat_a'), picture] })).toEqual(['1+ 份材料']);
    expect(chips({ ...library, materials: [picture] })).toEqual([]);
  });

  it('says a failed parse as a quiet chip on a successful extract or wait', () => {
    const extract = toolNode({
      toolName: 'extract_material',
      toolState: 'done',
      toolDetails: { materialId: 'mat_x', status: 'failed', started: false },
    });
    const wait = toolNode({
      toolName: 'wait_for_materials',
      toolState: 'done',
      toolDetails: { complete: true, materials: [{ materialId: 'mat_x', status: 'failed' }] },
    });
    for (const node of [extract, wait]) {
      expect(isWorkbenchToolFailed(node)).toBe(false);
      const presentation = presentTool(node);
      expect(presentation.errorText).toBeUndefined();
      expect(presentation.chips).toEqual([{ label: '解析失败', tone: 'neutral' }]);
    }
  });

  it('still shows an error when the material call itself failed', () => {
    const node = toolNode({
      toolName: 'list_materials',
      toolState: 'failed',
      toolDetails: { materials: [{ materialId: 'mat_x', extraction: { status: 'failed' } }] },
    });
    expect(isWorkbenchToolFailed(node)).toBe(true);
    expect(presentTool(node).errorText).toBe('检查材料失败');
  });
});

/**
 * One language on the timeline. A raw wire name is this rule table's seam
 * showing through the product, so the
 * label of every tool is pinned by name (in the default locale — every locale's
 * copy is checked in `workbench-i18n.test.ts`), and the runner's whole allowlist
 * is reconciled against the switch at the bottom of this file.
 */
describe('every tool has a verb of its own', () => {
  it.each([
    // The series layer.
    ['create_stage', '新建课堂'],
    ['read_stage_outline', '读取课堂大纲'],
    // Pages, narration and audio.
    ['generate_scene', '生成页面'],
    ['read_project', translate('workbench.tool.label.readProject')],
    ['write_project', translate('workbench.tool.label.writeProject')],
    ['edit_project_file', translate('workbench.tool.label.editProjectFile')],
    ['check_project', translate('workbench.tool.label.checkProject')],
    ['duplicate_scene', '复制页面'],
    ['generate_actions', '生成旁白'],
    ['generate_tts', '合成语音'],
    ['render_scene_preview', '预览页面'],
    ['edit_deck', '调整页序'],
    // Stage-document tools.
    ['read_stage', '读取课堂'],
    ['patch_stage', '编辑课堂'],
    ['grep_stage', '搜索课堂'],
    // Reading its own work.
    ['list_scenes', '检查当前课堂'],
    // Material, questions, the web.
    ['list_materials', '检查材料'],
    ['read_material', '读取材料'],
    ['use_material_media', '复用媒体素材'],
    ['search_material', '搜索材料'],
    ['ask_user', '向你确认'],
    ['web_search', '联网搜索'],
    ['fetch_url', '抓取网页'],
    // Personal history.
    ['search_classrooms', '搜索课堂'],
    ['read_classroom', '读取课堂'],
    ['search_chats', '搜索对话'],
    ['read_chat', '读取对话'],
  ])('labels %s as %s', (toolName, label) => {
    expect(presentTool(toolNode({ toolName })).label).toBe(label);
  });

  it('summarizes history pagination without exposing its raw payload', () => {
    expect(
      presentTool(
        toolNode({
          toolName: 'search_chats',
          toolArgs: { query: '语音', offset: 10, limit: 5 },
          toolDetails: { total: 5, nextOffset: 15, hasMore: true },
        }),
      ),
    ).toMatchObject({
      label: '搜索对话',
      subject: '语音',
      hidePayload: true,
      chips: [{ label: '5 条', tone: 'accent' }, { label: '11–15' }, { label: '还有下一页' }],
    });
  });

  it('keeps the page verb when the order is known', () => {
    // The order rides the label for the per-page tools, the same way
    // `generate_scene` has always said "generate page 3".
    expect(
      presentTool(toolNode({ toolName: 'generate_actions', toolDetails: { order: 3 } })).label,
    ).toBe('生成第 3 页旁白');
    expect(presentTool(toolNode({ toolName: 'generate_tts', toolArgs: { order: 2 } })).label).toBe(
      '合成第 2 页语音',
    );
  });
});

describe('series layer subjects', () => {
  it('keeps the name create_stage already carries', () => {
    expect(
      presentTool(
        toolNode({
          toolName: 'create_stage',
          toolArgs: { title: '第 1 天：先跑起来' },
          toolDetails: { stageId: 'stage-x', title: '第 1 天：先跑起来' },
        }),
      ),
    ).toMatchObject({ label: '新建课堂', subject: '第 1 天：先跑起来' });
  });

  it('reads a stage outline as its title and page list', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'read_stage_outline',
        toolArgs: { stageId: 'stage-x' },
        toolDetails: {
          stageId: 'stage-x',
          title: '第 1 天：先跑起来',
          pageCount: 2,
          pages: [
            { order: 1, title: '装环境', type: 'slide' },
            { order: 2, title: '第一个脚本', type: 'slide' },
          ],
        },
      }),
    );
    expect(presentation.subject).toBe('第 1 天：先跑起来');
    expect(presentation.detail).toBe('1. 装环境 · 2. 第一个脚本');
    expect(presentation.chips).toEqual([{ label: '2 页', tone: 'accent' }]);
  });
});

describe('generate_scene card', () => {
  it('names the page it is writing, and marks a revision as one', () => {
    expect(
      presentTool(toolNode({ toolName: 'generate_scene', toolArgs: { order: 4 } })).label,
    ).toBe('生成第 4 页');
    const revision = presentTool(
      toolNode({ toolName: 'generate_scene', toolArgs: { order: 4, instruction: '再加一个例子' } }),
    );
    expect(revision.label).toBe('生成第 4 页');
    expect(revision.chips).toEqual([{ label: '按指示修订', tone: 'accent' }]);
    expect(revision.detail).toBe('再加一个例子');
  });
});

describe('ask_user card', () => {
  it('shows the question and its option count, and hides the wire envelope', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'ask_user',
        toolArgs: {
          question: '这门课的听众是谁？',
          options: [
            { id: 'a', label: '零基础' },
            { id: 'b', label: '会另一门语言' },
          ],
        },
        toolDetails: {
          question: '这门课的听众是谁？',
          options: [
            { id: 'a', label: '零基础' },
            { id: 'b', label: '会另一门语言' },
          ],
        },
      }),
    );
    expect(presentation).toMatchObject({
      label: '向你确认',
      subject: '这门课的听众是谁？',
      // The question card and the answer form already render the question; the
      // disclosure would be the same sentence a third time.
      hidePayload: true,
    });
    expect(presentation.chips).toEqual([{ label: '2 个选项' }]);
  });
});

describe('audio details', () => {
  it('flags narration lines that never got audio', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'generate_actions',
        toolDetails: {
          sceneId: 'scene-1',
          order: 2,
          actions: [{}, {}, {}],
          audio: { synthesized: 2, missing: ['a3'] },
        },
      }),
    );
    expect(presentation.chips).toEqual([
      { label: '3 个动作', tone: 'accent' },
      { label: '2 句配了音' },
      { label: '1 句没配上音', tone: 'warn' },
    ]);
  });

  it('names the missing TTS provider instead of echoing the raw result', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'generate_tts',
        toolState: 'failed',
        toolDetails: { sceneId: 'scene-1', order: 2, provider: null },
        toolResultText: 'No server TTS provider is configured, so nothing was synthesized.',
      }),
    );
    expect(presentation.errorText).toBe('这台部署没有配置语音合成，这一页仍然没有声音');
  });
});

describe('DSL stage tools', () => {
  it('names the document subtree read_stage aimed at', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'read_stage',
        toolArgs: { stageId: 'stage-x', path: '/outline', detail: 'source' },
        toolDetails: { path: '/outline', detail: 'source', totalChars: 1024 },
      }),
    );
    expect(presentation).toMatchObject({ label: '读取课堂', subject: '大纲' });
    // The whole stage (path "") reads as the verb alone, never the wire id.
    expect(
      presentTool(toolNode({ toolName: 'read_stage', toolArgs: { stageId: 'stage-x', path: '' } }))
        .subject,
    ).toBeUndefined();
  });

  it('shows a page read as its page number and planned title, never the JSON path', () => {
    const plan = [{ order: 3, title: '光的折射', type: 'slide' }];
    const page = presentTool(
      toolNode({
        toolName: 'read_stage',
        toolArgs: { stageId: 'stage-x', path: '/scenes/3/actions', detail: 'source' },
      }),
      plan,
    );
    expect(page).toMatchObject({ subject: '光的折射', chips: [{ label: '第 3 页' }] });
    // A scene-id selector has no human name to show: the verb stands alone.
    const byId = presentTool(
      toolNode({
        toolName: 'read_stage',
        toolArgs: { stageId: 'stage-x', path: '/scenes/scene-a' },
      }),
      plan,
    );
    expect(byId.subject).toBeUndefined();
    expect(byId.chips).toEqual([]);
  });

  it('labels a page preview with the page order the result reports', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'render_scene_preview',
        toolArgs: { stageId: 'stage-x', sceneId: '2' },
        toolDetails: { sceneId: 'scene-b', order: 2 },
      }),
      [{ order: 2, title: '折射定律', type: 'slide' }],
    );
    expect(presentation).toMatchObject({ subject: '折射定律', chips: [{ label: '第 2 页' }] });
  });

  it('summarises a patch by its intent and the page it landed on', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'patch_stage',
        toolArgs: { stageId: 'stage-x', intent: '改标题为「光的折射」' },
        toolDetails: {
          intent: '改标题为「光的折射」',
          updated: { sceneId: 'scene-1', order: 3, type: 'slide', ops: 2 },
        },
      }),
    );
    expect(presentation).toMatchObject({
      label: '编辑课堂',
      subject: '改标题为「光的折射」',
      chips: [{ label: '第 3 页' }],
    });
  });

  it('reports grep_stage hits and truncation as chips', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'grep_stage',
        toolArgs: { stageId: 'stage-x', query: '折射', scope: 'text' },
        toolDetails: { query: '折射', scope: 'text', hits: [{}, {}], truncated: true },
      }),
    );
    expect(presentation).toMatchObject({ label: '搜索课堂', subject: '折射' });
    expect(presentation.chips).toEqual([
      { label: '2 处命中', tone: 'accent' },
      { label: '已截断', tone: 'warn' },
    ]);
  });
});

/**
 * Untrusted content discipline: tool results that carry fetched/material
 * content are DATA, never assistant speech. The row shows the labelled form —
 * the argument the reader chose, plus a chip that names the source as outside
 * the session — and the fetched body stays in the result section behind the
 * disclosure, never promoted to the one-line summary.
 */
describe('untrusted content stays labelled data', () => {
  it('labels a fetch_url refused by the session trust gate', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'fetch_url',
        toolArgs: { url: 'https://untrusted.example/page' },
        toolDetails: { trusted: { status: 'url_not_in_session' } },
        toolResultText: '<html>private remote body</html>',
      }),
    );
    expect(presentation).toMatchObject({
      label: '抓取网页',
      // The subject is the URL from the ARGUMENTS — product chrome — never the
      // fetched page's own title or body.
      subject: 'https://untrusted.example/page',
    });
    expect(presentation.chips).toContainEqual({ label: '来源不在本会话内', tone: 'warn' });
    // The fetched body is data, not speech: the presentation is built from the
    // argument and the trusted-status chip, and the raw body never leaks into
    // the summary or the disclosure text of the collapsed row.
    expect(presentation.subject).not.toContain('private remote body');
    expect(JSON.stringify(presentation)).not.toContain('private remote body');
  });

  it('does not claim untrustedness when the session trusted the fetch', () => {
    const presentation = presentTool(
      toolNode({
        toolName: 'fetch_url',
        toolArgs: { url: 'https://trusted.example/page' },
        toolDetails: { trusted: { status: 'done' } },
      }),
    );
    expect(presentation.chips).toEqual([]);
    expect(presentation.subject).toBe('https://trusted.example/page');
  });
});

/**
 * The reconciliation: every tool the agent runtime registers must have a row in
 * the presentation table. The allowlists below are the same sets the runner
 * builds its capability gate from, so a tool cannot enter the product without
 * passing through here.
 */
describe('material library rows', () => {
  const en = createWorkbenchTranslator('en-US');
  const chipsOf = (toolName: string, toolDetails: unknown, toolArgs = {}) =>
    presentTool(toolNode({ toolName, toolDetails, toolArgs }), [], en).chips.map(
      (chip) => chip.label,
    );

  it('distinguishes a missing material from an extraction error', () => {
    const error = (status: string) =>
      presentTool(
        toolNode({ toolName: 'extract_material', toolState: 'failed', toolDetails: { status } }),
        [],
        en,
      ).errorText;
    expect(error('not_found')).toBe('Material not found');
    expect(error('failed')).toBe('Material extraction failed');
  });

  it('says whether extract_material started the extraction, or found it going or done', () => {
    expect(chipsOf('extract_material', { status: 'pending', started: true })).toEqual(['Started']);
    expect(chipsOf('extract_material', { status: 'running', started: false })).toEqual([
      'Already in progress',
    ]);
    expect(chipsOf('extract_material', { status: 'done', started: false })).toEqual([
      'Already extracted',
    ]);
  });

  it('says whether a wait finished or ran out of time', () => {
    expect(chipsOf('wait_for_materials', { complete: true, timedOut: false })).toEqual([
      'Finished',
    ]);
    expect(chipsOf('wait_for_materials', { complete: false, timedOut: true })).toEqual([
      'Still extracting',
    ]);
  });

  it('shows what an organizing call changed, and when it changed nothing', () => {
    expect(chipsOf('list_material_folders', { folders: [{}, {}] })).toEqual(['2 folders']);
    expect(
      chipsOf('create_material_folder', { status: 'exists', created: false, name: 'Unit' }),
    ).toEqual(['Folder already existed']);
    expect(
      presentTool(
        toolNode({
          toolName: 'create_material_folder',
          toolDetails: { created: true, name: 'Unit 1' },
        }),
        [],
        en,
      ).subject,
    ).toBe('Unit 1');
    expect(chipsOf('rename_material_folder', { status: 'unchanged', name: 'Unit' })).toEqual([
      'No change',
    ]);
    expect(
      chipsOf('move_materials', { status: 'moved', materialIds: ['a', 'b'], folderId: 'f' }),
    ).toEqual(['2 materials']);
    // Named two, moved one: the row counts what moved.
    expect(
      chipsOf('move_materials', {
        status: 'moved',
        materialIds: ['a', 'b'],
        folderId: 'f',
        movedCount: 1,
      }),
    ).toEqual(['1 material']);
    expect(
      chipsOf('move_materials', { status: 'moved', materialIds: ['a'], folderId: null }),
    ).toEqual(['1 material', 'Moved out of folder']);
    // Nothing moved: no "moved out" (the result names no source folder either way).
    expect(
      chipsOf('move_materials', { status: 'unchanged', materialIds: ['a'], folderId: null }),
    ).toEqual(['No change']);
    expect(
      presentTool(
        toolNode({
          toolName: 'move_materials',
          toolState: 'failed',
          toolDetails: { status: 'not_movable', folderId: null },
        }),
        [],
        en,
      ).chips,
    ).toEqual([]);
    expect(chipsOf('rename_material', { status: 'unchanged', name: 'Lesson' })).toEqual([
      'No change',
    ]);
  });

  it('names the knowledge base in Chinese and hides the payload', () => {
    const zh = presentTool(toolNode({ toolName: 'create_material_folder', toolDetails: {} }));
    expect(zh.label).toBe('新建知识库文件夹');
    expect(zh.hidePayload).toBe(true);
    const refused = presentTool(
      toolNode({
        toolName: 'move_materials',
        toolState: 'failed',
        toolDetails: { status: 'not_movable' },
      }),
      [],
      en,
    );
    expect(refused.errorText).toBe('Could not move the materials');
    expect(refused.chips).toEqual([]);
  });
});

describe('a failed tool', () => {
  it.each(['generate_image', 'web_search', 'clip_audio', 'register_voice', 'import_pptx'])(
    'says in one sentence that %s failed, and keeps the raw result in the opened card',
    (toolName) => {
      const card = presentTool(
        toolNode({ toolName, toolState: 'failed', toolResultText: 'gateway 524: timed out' }),
        [],
        createWorkbenchTranslator('en-US'),
      );
      expect(card.errorText).toBeTruthy();
      expect(card.errorText).not.toContain('gateway');
      expect(card.hidePayload ?? false).toBe(false);
    },
  );
});

describe('allowlist ↔ presentation reconciliation', () => {
  it('keeps draft payloads collapsed and explains capacity without suggesting payment', () => {
    const card = presentTool(
      toolNode({
        toolName: 'check_project',
        toolState: 'failed',
        toolArgs: { order: 2, projectKey: 'internal-key' },
        toolDetails: { error: 'PROJECT_SANDBOX_BUSY' },
        toolResultText: 'raw tool output',
      }),
    );
    expect(card).toMatchObject({
      hidePayload: true,
      errorText: translate('workbench.tool.error.projectBusy'),
    });
    expect(JSON.stringify(card)).not.toMatch(/internal-key|raw tool output/);
    const ordinary = presentTool(
      toolNode({ toolName: 'generate_scene', toolArgs: { order: 2, type: 'pbl' } }),
    );
    expect(ordinary.chips).toContainEqual({ label: translate('workbench.tool.pageType.slide') });
    const published = presentTool(
      toolNode({
        toolName: 'publish_project',
        toolArgs: { order: 2, title: 'Stairs', revision: 4, projectKey: 'verified' },
      }),
    );
    expect(published).toMatchObject({ subject: 'Stairs', hidePayload: true });
    expect(published.chips).toContainEqual({
      label: translate('workbench.tool.pageType.project'),
    });
  });

  const runnerTools = [
    ...DSL_COURSE_TOOL_NAMES,
    ...GENERATION_TOOL_NAMES,
    ...PROJECT_TOOL_NAMES,
    ...COURSE_AUDIO_DECK_TOOL_NAMES,
    MATERIAL_MEDIA_TOOL_NAME,
    RENDER_SCENE_PREVIEW_TOOL_NAME,
    ...CURRICULUM_ALLOWLIST,
    ...MATERIAL_TOOL_NAMES,
    ...MATERIAL_LIBRARY_TOOL_NAMES,
    ...ROSTER_TOOL_NAMES,
    ...VOICE_CLONE_TOOL_NAMES,
    ...SKILL_EDIT_TOOL_NAMES,
    // Registered on their own, each under its exported name.
    GENERATE_IMAGE_TOOL_NAME,
    GENERATE_VIDEO_TOOL_NAME,
    IMPORT_PPTX_TOOL_NAME,
    ...PERSONAL_HISTORY_TOOL_NAMES,
    'create_skill',
    // ask_user is the runner's minimal agent latch; web_search and fetch_url are
    // capability-gated; `read` is Pi's native skill read, registered whenever
    // any skill is installed.
    'ask_user',
    'web_search',
    'fetch_url',
    'read',
  ];

  it.each(runnerTools)('%s has a label of its own, not its wire name', (toolName) => {
    const presentation = presentTool(toolNode({ toolName }));
    expect(presentation.label, `${toolName} falls through to the default branch`).not.toBe(
      toolName,
    );
    // Not merely "different": a real sentence in every supported locale. A label
    // that resolves to its own copy key would satisfy "not the wire name" while
    // rendering `workbench.tool.label.x` on the card.
    for (const locale of supportedLocales) {
      const label = presentTool(
        toolNode({ toolName }),
        [],
        createWorkbenchTranslator(locale.code),
      ).label;
      expect(label, `${toolName} has no ${locale.code} label`).not.toMatch(/^workbench\./);
      expect(label.trim(), `${toolName} has an empty ${locale.code} label`).not.toBe('');
    }
  });

  it('covers the whole runner allowlist, so this list cannot silently shrink', () => {
    // A sanity floor on the fixture itself: if a refactor empties one of the
    // imported sets, the it.each above would pass vacuously.
    expect(runnerTools.length).toBeGreaterThanOrEqual(22);
    for (const tool of ['generate_scene', 'create_stage', 'fetch_url', 'read_stage']) {
      expect(runnerTools, tool).toContain(tool);
    }
    // The retired planning tools are not in the allowlist (their presentation
    // rows above still exist so historical transcripts replay cleanly).
    expect(runnerTools).not.toContain('generate_outline');
    expect(runnerTools).not.toContain('generate_roster');
    for (const legacy of [
      'read_scene',
      'edit_slide',
      'edit_quiz',
      'edit_widget',
      'edit_actions',
      'edit_pbl',
    ]) {
      expect(runnerTools).not.toContain(legacy);
      expect(presentTool(toolNode({ toolName: legacy })).label).toBe(legacy);
    }
  });
});
