import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ElementRef } from '@/lib/workbench/element-refs';
import { useElementRefsStore } from '@/lib/store/element-refs';
import { settleSentElementRefs } from '@/lib/workbench/element-ref-send-result';

const elementRef: ElementRef = {
  kind: 'slide-element',
  stageId: 'stage-1',
  sceneId: 'scene-1',
  elementId: 'title-1',
  elementType: 'text',
  label: '文本 · 折射定律',
  snapshotText: '折射定律',
};

afterEach(() => {
  useElementRefsStore.setState({
    ownerSessionId: null,
    refs: [],
    hovered: null,
    nextGeneration: 1,
  });
});

describe('settleSentElementRefs', () => {
  it.each([
    ['clears the refs a conversation took', true, 0],
    ['keeps, and says so, the refs of a conversation about no course', false, 1],
  ])('%s', (_label, elementRefsAccepted, left) => {
    const store = useElementRefsStore.getState();
    store.attachOwner('sess-1');
    store.add(elementRef);
    const sent = useElementRefsStore.getState().refs;
    const warnUnsupported = vi.fn();

    settleSentElementRefs({ sessionId: 'sess-1', sent, elementRefsAccepted, warnUnsupported });

    expect(warnUnsupported).toHaveBeenCalledTimes(left);
    expect(useElementRefsStore.getState().refs).toHaveLength(left);
  });
});
