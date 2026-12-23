import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { BrowserDocumentStore, HttpDocumentStore } from '@openmaic/storage';
import { createDefaultSlide, createDefaultTextElement } from '@/lib/edit/slide-edit-elements';
import { rewriteImportedSlideMediaRefs } from '@/lib/import/use-import-classroom';
import {
  validateElementPatch,
  validateSlideCanvas,
} from '@/lib/server/agent-runtime/course-edit/element-schema';

const marked = {
  ...createDefaultTextElement('t'),
  autoHeight: true as const,
  textOverflow: { key: 'v1:' + '0'.repeat(64), left: 0, top: 0, right: 0, bottom: 0 },
};
const slide = { ...createDefaultSlide('c'), elements: [marked] };
const scene = {
  id: 's',
  stageId: 'stage',
  title: 's',
  type: 'slide' as const,
  order: 1,
  content: { type: 'slide' as const, canvas: slide },
  actions: [],
};
describe('slide sizing compatibility', () => {
  it('preserves legacy frames and keyed zero extents across actual document store reopen and row updates', async () => {
    const indexedDB = new IDBFactory();
    const open = () => new BrowserDocumentStore({ indexedDB, dbName: 'slide-sizing' });
    const legacy = createDefaultTextElement('old');
    const original = {
      ...scene,
      content: { ...scene.content, canvas: { ...slide, elements: [legacy, marked] } },
    };
    await open().saveDocument({
      stage: { id: 'stage', name: 'course', createdAt: 1, updatedAt: 2 },
      scenes: [original],
    });
    const reopened = await open().getScene('stage', 's');
    expect(reopened?.content).toEqual(original.content);
    await open().putScene('stage', { ...original, title: 'renamed' });
    expect((await open().loadDocument('stage'))?.scenes[0].content).toEqual(original.content);
    const fixed = { ...marked };
    delete (fixed as { autoHeight?: true }).autoHeight;
    await open().putScene('stage', {
      ...original,
      content: { ...original.content, canvas: { ...slide, elements: [legacy, fixed] } },
    });
    expect((await open().getScene('stage', 's'))?.content).toEqual({
      ...original.content,
      canvas: { ...slide, elements: [legacy, fixed] },
    });
  });
  it('removes externally supplied rights and extents without changing the original', () => {
    const imported = rewriteImportedSlideMediaRefs(slide, {
      refToNewId: new Map(),
      posterRefToNewId: new Map(),
      posterByMediaRef: new Map(),
    });
    expect(imported.elements).toEqual([createDefaultTextElement('t')]);
    expect(marked.autoHeight).toBe(true);
  });
  it('allows edits to a marked element without opening the model patch contract', () => {
    const moved = { ...slide, elements: [{ ...marked, left: 70 }] };
    expect(validateSlideCanvas(moved, slide)).toEqual([]);
    expect(
      validateSlideCanvas(moved, { ...slide, elements: [createDefaultTextElement('t')] }).length,
    ).toBeGreaterThan(0);
    expect(validateElementPatch('text', { autoHeight: true }).length).toBeGreaterThan(0);
    expect(
      validateElementPatch('text', { textOverflow: marked.textOverflow }).length,
    ).toBeGreaterThan(0);
  });
  it('round trips the same fields over normal, aggregate and keepalive PUTs', async () => {
    const sent: Request[] = [];
    const store = new HttpDocumentStore({
      baseUrl: 'http://local',
      fetch: async (url, init) => {
        sent.push(new Request(url, init));
        return new Response(null, { status: 204 });
      },
    });
    await store.putScene('stage', scene);
    await store.putScene('stage', scene, { keepalive: true });
    await store.saveDocument({
      stage: { id: 'stage', name: 'title', createdAt: 1, updatedAt: 2 },
      scenes: [scene],
    });
    expect(sent).toHaveLength(3);
    expect(sent[1].keepalive).toBe(true);
    for (const req of sent) {
      const body = await req.json();
      expect((body.scenes?.[0] ?? body).content.canvas.elements).toEqual([marked]);
    }
  });
});

it.each(['image', 'video', 'audio'])('strips sizing before %s media early returns', (type) => {
  const element = { type, id: 'media', src: 'https://example.org/media', height: 182 };
  const result = rewriteImportedSlideMediaRefs(
    { ...slide, elements: [{ ...element, autoHeight: true, textOverflow: 'old' } as never] },
    { refToNewId: new Map(), posterRefToNewId: new Map(), posterByMediaRef: new Map() },
  );
  expect(result.elements).toEqual([element]);
});

it('leaves primitive ZIP entries in place while stripping sizing from real elements', () => {
  const elements = [3, marked] as never[];
  const result = rewriteImportedSlideMediaRefs(
    { ...slide, elements },
    { refToNewId: new Map(), posterRefToNewId: new Map(), posterByMediaRef: new Map() },
  );
  expect(result.elements).toEqual([3, createDefaultTextElement('t')]);
  expect(elements).toEqual([3, marked]);
  expect(marked.autoHeight).toBe(true);
  expect(marked.textOverflow).toBeDefined();
});
