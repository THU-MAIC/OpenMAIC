import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { isPBLV3Reference } from '@openmaic/dsl';
import { ProjectReference } from '@/runtime/contract/schema/pbl-studies';
import { buildOpenApi } from '@/runtime/contract/codegen';
import openapi from '@/runtime/contract/generated/openapi.json';
import { createRuntimeClient, RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { operations, type OperationDefinition } from '@/runtime/contract/routes';
import {
  GenerationInput,
  GenerationSnapshot,
  StartGenerationBody,
} from '@/runtime/contract/schema/generations';
import { parseRunInput } from '@/lib/server/generation/run/input';
import type { GenerationRunSnapshot } from '@/lib/server/generation/run/types';

const entries = Object.entries(operations) as [string, OperationDefinition][];

describe('runtime contract', () => {
  it('accepts video and subtitle requests with the supported settings', () => {
    const { body } = operations.startExport;
    for (const format of ['video', 'video-project', 'subtitles-srt', 'subtitles-vtt']) {
      expect(Value.Check(body, { format })).toBe(true);
      expect(
        Value.Check(body, {
          format,
          resolution: '4k',
          fps: 60,
          quality: 'high',
          burnInSubtitles: true,
        }),
      ).toBe(true);
    }
    for (const option of [
      { resolution: '480p' },
      { fps: 25 },
      { quality: 'best' },
      { burnInSubtitles: 'yes' },
    ]) {
      expect(Value.Check(body, { format: 'video', ...option })).toBe(false);
    }
  });
  const controllerToken = 'a'.repeat(43);
  const selection = { sceneId: 's', agents: [{ source: 'course', id: 'teacher' }] };
  const action = { ...selection, discussionActionId: 'discuss' };
  const control = { turnSeq: 1, controlSeq: 2 };
  const position = { seq: 3, event: 0, offset: 1 };

  it('lists only bounded opening summaries for a specified course', () => {
    const { query, response } = operations.listClassroomChats;
    const courseId = 'course';
    for (const input of [
      {},
      { courseId: '' },
      { courseId, limit: 0 },
      { courseId, limit: 201 },
      { courseId, limit: 1.5 },
    ]) {
      expect(Value.Check(query, input)).toBe(false);
    }
    expect(Value.Check(query, { courseId })).toBe(true);
    expect(Value.Check(query, { courseId, limit: 200, cursor: 'opaque' })).toBe(true);
    const opening = { courseId, id: 'chat', createdAt: 1 };
    const question = { ...opening, kind: 'question', questionPreview: '🦊'.repeat(300) };
    const discussion = { ...opening, kind: 'discussion', sceneId: 's', discussionActionId: 'd' };
    expect(
      Value.Check(response.schema, { chats: [question, discussion], nextCursor: 'next' }),
    ).toBe(true);
    for (const item of [
      { ...question, questionPreview: '🦊'.repeat(301) },
      { ...question, controllerToken },
      { ...discussion, questionPreview: 'invented' },
      { ...opening, kind: 'discussion' },
    ]) {
      expect(Value.Check(response.schema, { chats: [item] })).toBe(false);
    }
  });

  it('requires an explicit scene and agent selection and only opens discussions from a course action', () => {
    const start = operations.startClassroomChat.body;
    const base = { courseId: 'course', controllerToken };
    const first = { ...base, kind: 'question', question: 'Why?', selection };
    const discussion = { ...base, kind: 'discussion', selection: action };
    const ask = { ...control, controllerToken, position, question: 'How?', selection };
    for (const [schema, input] of [
      [start, first],
      [operations.askClassroomChat.body, ask],
    ] as const) {
      expect(Value.Check(schema, input)).toBe(true);
      for (const extra of [
        { question: ' ' },
        { history: [] },
        { controllerId: 'client' },
        { selection: undefined },
        { selection: action },
        { selection: { ...selection, sceneId: '' } },
        { selection: { ...selection, agents: [] } },
        { selection: { ...selection, agents: [...selection.agents, ...selection.agents] } },
        { selection: { ...selection, agents: [{ source: 'author', id: 'teacher' }] } },
      ])
        expect(Value.Check(schema, { ...input, ...extra })).toBe(false);
    }
    expect(Value.Check(start, discussion)).toBe(true);
    for (const extra of [
      { kind: undefined },
      { question: 'Why?' },
      { selection },
      { selection: { ...action, discussionActionId: '' } },
      { selection: { ...action, topic: 'override' } },
    ])
      expect(Value.Check(start, { ...discussion, ...extra })).toBe(false);
  });

  it('separates classroom chat playback from control and event delivery', () => {
    const page = { ...control, controllerToken };
    expect(Value.Check(operations.resumeClassroomChat.body, page)).toBe(true);
    expect(Value.Check(operations.resumeClassroomChat.body, { ...page, position })).toBe(false);
    for (const schema of [
      operations.stopClassroomChat.body,
      operations.progressClassroomChat.body,
    ]) {
      expect(Value.Check(schema, { ...page, position: null })).toBe(true);
      expect(Value.Check(schema, { ...page, position })).toBe(true);
      expect(Value.Check(schema, page)).toBe(false);
      for (const extra of [
        { turnSeq: 0 },
        { controlSeq: 0 },
        { controllerToken: 'short' },
        { controllerToken: undefined },
        { position: { ...position, offset: -1 } },
      ])
        expect(Value.Check(schema, { ...page, position, ...extra })).toBe(false);
    }
    const frame = {
      ...control,
      type: 'turn',
      id: 'chat',
      seq: 3,
      status: 'running',
      phase: 'live',
      position: null,
      fragments: [
        { seq: 3, event: 0, messageId: 'm', agentId: 'teacher', text: 'a' },
        { seq: 3, event: 2, messageId: 'm', agentId: 'teacher', text: 'b' },
      ],
    };
    expect(Value.Check(operations.streamClassroomChatEvents.response.frame, frame)).toBe(true);
    expect(
      Value.Check(operations.streamClassroomChatEvents.response.frame, {
        ...frame,
        executionId: 'private',
      }),
    ).toBe(false);
  });

  it('publishes a stored edit by source and confirms only exact publication frames', () => {
    const page = { ...control, controllerToken };
    const source = { seq: 3, event: 0 };
    const publish = operations.publishClassroomWhiteboard.body;
    expect(Value.Check(publish, { ...page, source })).toBe(true);
    expect(Value.Check(publish, { ...control, source })).toBe(false);
    for (const invalid of [{ seq: 0 }, { seq: 1.5 }, { event: -1 }, { event: 0.5 }])
      expect(Value.Check(publish, { ...page, source: { ...source, ...invalid } })).toBe(false);
    for (const extra of [{ payload: {} }, { sessionId: 's' }, { basePin: 'pin' }]) {
      expect(Value.Check(publish, { ...page, source, ...extra })).toBe(false);
      expect(Value.Check(publish, { ...page, source: { ...source, ...extra } })).toBe(false);
    }
    const digest = 'sha256:' + 'a'.repeat(64);
    const {
      params,
      response: { schema: response },
    } = operations.getClassroomWhiteboardFrame;
    expect(Value.Check(params, { id: 'chat', frameSeq: '3' })).toBe(true);
    for (const frameSeq of ['0', '03', '-1', '1e2', '2.5'])
      expect(Value.Check(params, { id: 'chat', frameSeq })).toBe(false);
    const empty = { whiteboard: null, digest };
    expect(Value.Check(response, { ...empty, kind: 'base' })).toBe(true);
    expect(Value.Check(response, { ...empty, kind: 'publication' })).toBe(false);
    expect(Value.Check(response, { kind: 'publication', whiteboard: {}, digest })).toBe(true);
    const accepts = (frame: object) =>
      Value.Check(operations.progressClassroomChat.body, { ...page, position: null, frame });
    expect(Value.Check(operations.progressClassroomChat.body, { ...page, position })).toBe(true);
    const ack = { publicationSeq: 4, digest, kind: 'prepared' };
    expect(accepts(ack)).toBe(true);
    expect(accepts({ ...ack, kind: 'displayed' })).toBe(true);
    for (const extra of [
      { digest: 'bad' },
      { kind: 'hidden' },
      { publicationSeq: 1 },
      { publicationSeq: Number.MAX_SAFE_INTEGER + 1 },
      { visible: false },
    ])
      expect(accepts({ ...ack, ...extra })).toBe(false);
  });

  it('carries ordered public actions and later updates without exposing the rehearsal', () => {
    const state = { ...control, id: 'chat', seq: 6, status: 'generated', position: null };
    const snapshot = { ...state, courseId: 'course', kind: 'question', question: 'Why?' };
    const turn = { ...state, type: 'turn', phase: 'live' };
    const base = { kind: 'whiteboard_base', seq: 2, event: 0 };
    const panel = { kind: 'whiteboard_panel', seq: 3, event: 0, effect: 'open' };
    const edit = { kind: 'whiteboard_edit', seq: 3, event: 3 };
    const publication = { publicationSeq: 5 };
    const fragment = { seq: 3, event: 2, messageId: 'm', agentId: 'teacher', text: 'Here' };
    const stream = operations.streamClassroomChatEvents.response.frame;
    expect(
      Value.Check(stream, {
        ...turn,
        phase: 'backlog',
        fragments: [fragment],
        actions: [base, panel, edit],
      }),
    ).toBe(true);
    for (const [schema, body] of [
      [operations.getClassroomChatSnapshot.response.schema, snapshot],
      [stream, turn],
    ] as const) {
      const accepts = (...actions: object[]) =>
        Value.Check(schema, { ...body, fragments: [], actions });
      expect(accepts(base, panel, edit)).toBe(true);
      expect(accepts({ ...panel, effect: 'close' })).toBe(true);
      expect(accepts({ ...edit, publication })).toBe(true);
      for (const confirmation of ['displayed', 'prepared'])
        expect(accepts({ ...edit, publication: { ...publication, confirmation } })).toBe(true);
      expect(accepts({ ...base, basePin: 'private' })).toBe(false);
      expect(accepts({ ...panel, effect: 'hidden' })).toBe(false);
      expect(accepts({ ...edit, payload: {} })).toBe(false);
      expect(accepts({ ...edit, publication: { confirmation: 'prepared' } })).toBe(false);
    }
  });

  it('limits classroom outcomes and local effects to playback fields', () => {
    const state = {
      ...control,
      id: 'chat',
      seq: 6,
      status: 'generated',
      position: null,
      fragments: [],
    };
    const source = { seq: 4, event: 1 };
    const spot = { ...source, kind: 'spotlight', sceneId: 's', elementId: 'e', dimOpacity: 0 };
    const base = { seq: 6, event: 0, teachingAgentFailedOrEmpty: true };
    const wait = { ...base, kind: 'wait', options: ['A', 'B'], fromAgentId: 'teacher' };
    const close = { ...base, kind: 'soft_close' };
    for (const [schema, fields] of [
      [
        operations.getClassroomChatSnapshot.response.schema,
        { courseId: 'c', kind: 'question', question: '?' },
      ],
      [operations.streamClassroomChatEvents.response.frame, { type: 'turn', phase: 'live' }],
    ] as const) {
      const accepts = (outcome: object, action: object = spot) =>
        Value.Check(schema, { ...state, ...fields, outcome, actions: [action] });
      for (const kind of ['completed', 'no_response', 'wait', 'soft_close'])
        expect(accepts({ ...base, kind })).toBe(true);
      for (const endReason of ['user_goodbye', 'user_done', 'back_to_lesson', 'lesson_complete'])
        expect(accepts({ ...close, endReason })).toBe(true);
      expect(accepts(wait)).toBe(true);
      for (const options of [
        ['A'],
        ['A', 'A'],
        ['A', ' '],
        ['A', 'B', 'C', 'D', 'E'],
        ['A', 'x'.repeat(61)],
      ])
        expect(accepts({ ...wait, options })).toBe(false);
      expect(accepts({ ...close, endReason: 'delegation_limit' })).toBe(false);
      expect(accepts({ ...wait, prompt: 'private' })).toBe(false);
      expect(accepts({ ...wait, kind: 'soft_close' })).toBe(false);
      for (const extra of [
        { elementId: '' },
        { sceneId: '' },
        { params: {} },
        { publication: { publicationSeq: 5 } },
      ])
        expect(accepts(wait, { ...spot, ...extra })).toBe(false);
    }
  });

  it('documents temporary failures before a classroom snapshot or stream opens', () => {
    expect(operations.getClassroomChatSnapshot.errors).toContain(503);
    expect(operations.streamClassroomChatEvents.errors).toContain(503);
  });

  it('requires a speaker on every fragment in snapshots and streamed turns', () => {
    const state = { ...control, id: 'chat', seq: 3, status: 'running', position: null };
    const snapshot = {
      ...state,
      courseId: 'course',
      kind: 'discussion',
      sceneId: 's',
      discussionActionId: 'd',
    };
    const turn = { ...state, type: 'turn', phase: 'live' };
    const first = { seq: 3, event: 0, messageId: 'm1', agentId: 'teacher', text: 'Why?' };
    const second = { seq: 3, event: 2, messageId: 'm2', text: 'Because...' };
    for (const [schema, base] of [
      [operations.getClassroomChatSnapshot.response.schema, snapshot],
      [operations.streamClassroomChatEvents.response.frame, turn],
    ] as const) {
      const valid = (fragment: object) =>
        Value.Check(schema, { ...base, fragments: [first, fragment] });
      expect(valid({ ...second, agentId: 'student' })).toBe(true);
      expect(valid(second)).toBe(false);
      expect(valid({ ...second, agentId: '' })).toBe(false);
    }
  });

  it('distinguishes questions from course discussions in snapshots and opening events', () => {
    const stream = operations.streamClassroomChatEvents.response.frame;
    const first = {
      type: 'turn_started',
      phase: 'backlog',
      id: 'chat',
      seq: 1,
      turnSeq: 1,
      controlSeq: 1,
      previousPosition: null,
    };
    const opening = { ...first, kind: 'question', question: 'Why?' };
    expect(Value.Check(stream, { ...opening, actions: [] })).toBe(false);
    const next = {
      ...opening,
      phase: 'live',
      seq: 5,
      turnSeq: 5,
      controlSeq: 5,
      question: 'How?',
      previousPosition: { seq: 3, event: 2, offset: 1 },
    };
    const snapshot = {
      id: 'chat',
      courseId: 'course',
      seq: 3,
      ...control,
      position,
      status: 'running',
      fragments: [],
    };
    const discussion = { kind: 'discussion', sceneId: 's', discussionActionId: 'discuss' };
    for (const [schema, base] of [
      [stream, first],
      [operations.getClassroomChatSnapshot.response.schema, snapshot],
    ] as const) {
      expect(Value.Check(schema, { ...base, kind: 'question', question: 'Why?' })).toBe(true);
      expect(Value.Check(schema, { ...base, ...discussion })).toBe(true);
      for (const extra of [
        { question: 'Why?' },
        { discussionActionId: undefined },
        { controllerToken },
      ]) {
        expect(Value.Check(schema, { ...base, ...discussion, ...extra })).toBe(false);
      }
    }
    expect(Value.Check(stream, { ...first, ...discussion, previousPosition: position })).toBe(
      false,
    );
    expect(Value.Check(stream, next)).toBe(true);
    for (const field of ['question', 'previousPosition', 'seq', 'controlSeq', 'turnSeq'] as const) {
      expect(
        Value.Check(stream, {
          ...next,
          [field]: field === 'question' || field === 'previousPosition' ? undefined : 0,
        }),
      ).toBe(false);
    }
    expect(
      Value.Check(stream, { ...next, previousPosition: { ...next.previousPosition, seq: 0 } }),
    ).toBe(false);
    expect(Value.Check(stream, { ...next, position: next.previousPosition })).toBe(false);
  });

  it('requires a write-only page token and documents contention on all classroom commands', () => {
    const commands = Object.values(operations).filter(
      (op) => op.tag === 'classroom-chats' && op.method === 'POST',
    );
    expect(commands).toHaveLength(6);
    for (const op of commands) {
      expect(op.errors).toContain(503);
      for (const shape of 'anyOf' in op.body ? op.body.anyOf : [op.body]) {
        expect(shape).toMatchObject({
          required: expect.arrayContaining(['controllerToken']),
          properties: { controllerToken: { writeOnly: true } },
        });
      }
      expect(JSON.stringify(op.response)).not.toContain('controllerToken');
    }
  });

  it('commits the OpenAPI document the schemas generate', () => {
    // The exact bytes (formatting included) are checked by `pnpm check:runtime-contract`.
    expect(openapi).toEqual(buildOpenApi());
  });

  it('accepts the same project bindings as the course reader', () => {
    const hash = 'a'.repeat(64);
    for (const binding of [
      {},
      { assetId: 'asset', checksum: hash },
      { packageId: hash },
      { assetId: 'asset' },
      { checksum: hash },
      { packageId: hash, assetId: 'asset' },
      { packageId: hash, checksum: hash },
      { packageId: hash, assetId: 'asset', checksum: hash },
    ]) {
      const ref = { id: 'sample', version: '1', ...binding };
      expect(Value.Check(ProjectReference, ref), JSON.stringify(ref)).toBe(isPBLV3Reference(ref));
    }
  });

  it('declares exactly the path parameters each path names', () => {
    for (const [, operation] of entries) {
      const placeholders = [...operation.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
      expect(Object.keys(operation.params?.properties ?? {})).toEqual(placeholders);
    }
  });

  it('gives every command an Idempotency-Key and the shared receipt', () => {
    const doc = buildOpenApi() as {
      paths: Record<string, Record<string, { parameters?: { name: string; in: string }[] }>>;
    };
    for (const [, operation] of entries) {
      const parameters = doc.paths[operation.path]![operation.method.toLowerCase()]!.parameters;
      const hasKey = !!parameters?.some((p) => p.in === 'header' && p.name === 'Idempotency-Key');
      expect(hasKey).toBe(!!operation.command);
      if (operation.command) {
        expect(operation.method).toBe('POST');
        expect(operation.response).toMatchObject({ kind: 'json', status: 202 });
      }
    }
  });

  it('takes a key of the owner in write-only fields and answers none', () => {
    const secrets = /"(apiKey|key|token|secret)"/;
    const answers = entries.map(([, operation]) => JSON.stringify(operation.response));
    for (const answer of answers) expect(answer).not.toMatch(/"writeOnly"|"apiKey"/);
    for (const name of ['updateModelSettings', 'updateSandboxSettings'] as const) {
      const body = JSON.stringify(operations[name].body);
      expect(body, name).toMatch(secrets);
      expect(body, name).toContain('"writeOnly":true');
    }
  });

  it('refuses a field it does not know in every change of the account', () => {
    for (const [name, body] of [
      ['updateProfile', { expectedSeq: 0, nickname: 'Ada' }],
      ['updatePreferences', { speechSpeed: 1.25, agentIds: ['teacher'] }],
      ['copyCourse', {}],
      ['updateSandboxSettings', { revision: 0, reset: true }],
    ] as const) {
      expect(Value.Check(operations[name].body, body), name).toBe(true);
      expect(Value.Check(operations[name].body, { ...body, ownerId: 'x' }), name).toBe(false);
    }
  });

  it('resolves every reference in the OpenAPI document', () => {
    const schemas = (openapi as { components: { schemas: Record<string, unknown> } }).components
      .schemas;
    const refs = JSON.stringify(openapi).match(/#\/components\/schemas\/\w+/g) ?? [];
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(schemas).toHaveProperty(ref.split('/').pop()!);
  });

  it('accepts what the existing start route accepts, and stores it as GenerationInput', () => {
    const body = {
      requirement: 'Photosynthesis',
      materialIds: [],
      agents: { mode: 'preset', agentIds: ['default-1'] },
      outlineReview: 'countdown',
      voice: { providerId: 'openai', voiceId: 'alloy', speed: 1.2 },
    };
    expect(Value.Check(StartGenerationBody, body)).toBe(true);
    const parsed = parseRunInput(body);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(Value.Check(GenerationInput, parsed.value)).toBe(true);
    expect(Value.Check(StartGenerationBody, { requirement: '' })).toBe(false);
  });

  it('expresses a stored run snapshot as it is', () => {
    const run: GenerationRunSnapshot = {
      id: 'run-AAAAAAAAAAAAAAAA',
      state: 'awaiting_outline_confirmation',
      step: null,
      seq: 7,
      input: {
        requirement: 'r',
        materialIds: [],
        interactive: false,
        taskEngine: false,
        agents: { mode: 'auto' },
        outlineReview: 'wait',
      },
      outline: {
        outlines: [
          {
            id: 'scene-1',
            type: 'slide',
            title: 'Intro',
            description: 'd',
            keyPoints: ['a'],
            order: 1,
            design: 'kept as it is',
          },
        ],
        languageDirective: 'English',
        taskEngineMode: false,
        revision: 1,
      },
      agents: null,
      stageId: null,
      progress: { scenesTotal: 1, scenesCompleted: 0 },
      error: null,
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:01.000Z',
    };
    expect(Value.Check(GenerationSnapshot, { ...run, media: {} })).toBe(true);
  });
});

describe('runtime SDK client', () => {
  it('sends playback credentials only in the body and preserves the shared receipt sequence', async () => {
    const receipt = {
      idempotencyKey: 'p',
      duplicate: true,
      resource: { type: 'classroom_chat', id: 'chat' },
      seq: 3,
    };
    const fetch = vi.fn(async () => Response.json(receipt, { status: 202 }));
    const client = createRuntimeClient({ baseUrl: 'http://127.0.0.1:9', token: 't', fetch });
    const body = { turnSeq: 1, controlSeq: 2, controllerToken: 'a'.repeat(43), position: null };
    await expect(
      client.progressClassroomChat({ id: 'chat', idempotencyKey: 'p', body }),
    ).resolves.toEqual(receipt);
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('http://127.0.0.1:9/v1/classroom-chats/chat/progress');
    expect(init.headers).toMatchObject({ 'idempotency-key': 'p' });
    expect(JSON.stringify(init.headers)).not.toContain(body.controllerToken);
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  it('sends the token, the idempotency key and the body, and answers the receipt', async () => {
    const receipt = {
      idempotencyKey: 'k-1',
      duplicate: false,
      resource: { type: 'generation', id: 'run-AAAAAAAAAAAAAAAA' },
      seq: 3,
    };
    const fetch = vi.fn(async () => Response.json(receipt, { status: 202 }));
    const client = createRuntimeClient({
      baseUrl: 'http://127.0.0.1:9/prefix/',
      token: 't',
      fetch,
    });
    await expect(
      client.confirmGenerationOutline({
        id: 'run-AAAAAAAAAAAAAAAA',
        idempotencyKey: 'k-1',
        body: { outlineRevision: 2 },
      }),
    ).resolves.toEqual(receipt);
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe(
      'http://127.0.0.1:9/prefix/v1/generations/run-AAAAAAAAAAAAAAAA/confirm-outline',
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      authorization: 'Bearer t',
      'idempotency-key': 'k-1',
      'content-type': 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual({ outlineRevision: 2 });
  });

  it('sends the bytes of a part as they are, and answers a file unread', async () => {
    const file = new Response(new Uint8Array([1, 2]));
    const fetch = vi.fn(async (url: unknown) =>
      String(url).endsWith('/content') ? file : Response.json({ number: 2, bytes: 3, sha256: '' }),
    );
    const client = createRuntimeClient({ baseUrl: '/api', fetch: fetch as never });
    const body = new Uint8Array([0, 255, 0]);
    await expect(client.putMaterialPart({ id: 'm 1', number: '2', body })).resolves.toMatchObject({
      bytes: 3,
    });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/materials/m%201/parts/2');
    expect(init).toMatchObject({
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(init.body).toBe(body);
    await expect(client.getMaterialContent({ id: 'm1' })).resolves.toBe(file);
    expect(file.bodyUsed).toBe(false);
  });

  it('sends a PUT with a schema as JSON, and lets it outlive the page when asked', async () => {
    const answer = { position: { sceneId: 'p1', actionIndex: 2, updatedAt: 1 } };
    const fetch = vi.fn(async () => Response.json(answer));
    const client = createRuntimeClient({ baseUrl: '/api', fetch: fetch as never });
    const body = { sceneId: 'p1', actionIndex: 2 };
    await expect(
      client.putCourseProgress({ id: 'c1', body }, { keepalive: true }),
    ).resolves.toEqual(answer);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/courses/c1/progress');
    expect(init).toMatchObject({
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    });
  });

  it('uses the custom JSON reader only for JSON, never for files or study events', async () => {
    const json = Response.json({ samples: [] });
    const file = new Response(new Uint8Array([0, 255]));
    const events = new Response('data: {}\n\n');
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json)
      .mockResolvedValueOnce(file)
      .mockResolvedValueOnce(events);
    const readJson = vi.fn((response: Response) => response.json());
    const client = createRuntimeClient({ baseUrl: '/api', fetch, readJson });

    await expect(client.listPblSamples()).resolves.toEqual({ samples: [] });
    await expect(client.getMaterialContent({ id: 'm1' })).resolves.toBe(file);
    await expect(client.streamPblStudyEvents({ id: 'study' })).resolves.toBe(events);
    expect(readJson).toHaveBeenCalledExactlyOnceWith(json);
    expect(file.bodyUsed).toBe(false);
    expect(events.bodyUsed).toBe(false);
  });

  it('puts the cursor in the query and answers the open stream', async () => {
    const stream = new Response('event: caught_up\ndata: {}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    const fetch = vi.fn(async () => stream);
    const client = createRuntimeClient({ baseUrl: 'http://127.0.0.1:9', token: 't', fetch });
    await expect(client.streamNotifications({ afterSeq: 4 })).resolves.toBe(stream);
    const [url] = fetch.mock.calls[0] as unknown as [URL];
    expect(String(url)).toBe('http://127.0.0.1:9/v1/notifications?afterSeq=4');
  });

  it('sends the principal header with the service key', async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const principal = {
      ownerId: 'user-1',
      kind: 'user' as const,
      roles: ['course:publish'],
      assurance: 'verified' as const,
    };
    const client = createRuntimeClient({
      baseUrl: 'http://127.0.0.1:9',
      token: 'service',
      principal,
      fetch,
    });
    await client.getCapabilities();
    const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    const header = (init.headers as Record<string, string>)['x-openmaic-principal']!;
    expect(JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))).toEqual(principal);
  });

  it('throws the error code and status of a refusal', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ error: { code: 'UNAUTHENTICATED', message: 'No' } }, { status: 401 }),
    );
    const client = createRuntimeClient({ baseUrl: 'http://127.0.0.1:9', token: 'bad', fetch });
    const error = await client.getCapabilities().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuntimeApiError);
    expect(error).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
  });
});
