// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InteractiveIframeHost,
  handleInteractivePickerMessage,
  handlePlaybackInteractivePickerMessage,
  resolveInteractivePickerMode,
} from '@/components/scene-renderers/InteractiveIframeHost';
import { mediaBridgeScript, MEDIA_CONTROL } from '@/lib/interactive/media-bridge';
import { useCanvasStore } from '@/lib/store/canvas';
import { useElementRefsStore } from '@/lib/store/element-refs';
import { useInteractiveIframePool } from '@/lib/store/interactive-iframe-pool';
import { useWidgetIframeStore } from '@/lib/store/widget-iframe';
import {
  ELEMENT_REF_SELECTOR_MAX,
  ELEMENT_SNAPSHOT_MAX,
  INTERACTIVE_OUTERHTML_MAX,
} from '@/lib/workbench/element-refs';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string) =>
      key === 'chat.elementReference.instruction'
        ? 'Click a courseware element · Esc to exit'
        : key,
  }),
}));

const translate = (key: string) => key;
const picked = {
  __maicInteractive: true,
  kind: 'element-picked',
  mode: 'editor',
  selector: '#cta',
  outerHTML: '<button id="cta">Start</button>',
  text: 'Start',
};
const resetInteractiveIframePool = useInteractiveIframePool.getState().reset;

afterEach(() => {
  useCanvasStore.getState().resetCanvasState();
  useInteractiveIframePool.setState({ reset: resetInteractiveIframePool });
  resetInteractiveIframePool();
  useWidgetIframeStore.setState({
    sendMessageByScene: {},
    documentTokenByScene: {},
    readyByScene: {},
    pendingMessagesByScene: {},
    activeSceneId: null,
  });
  useElementRefsStore.setState({
    ownerSessionId: null,
    refs: [],
    hovered: null,
    nextGeneration: 1,
  });
});

describe('InteractiveIframeHost picker messages', () => {
  it('waits for the local portal container and preserves the first iframe node', async () => {
    useInteractiveIframePool.setState({
      entries: {
        'scene-web': {
          srcDoc: '<div>Widget</div>',
          rect: { left: 0, top: 0, width: 960, height: 540 },
          clip: { left: 0, top: 0, width: 960, height: 540 },
          owner: 'test-owner',
          tick: 1,
        },
      },
      activeSceneId: 'scene-web',
      tick: 1,
    });
    const container = document.createElement('div');
    const portal = document.createElement('div');
    document.body.append(container, portal);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(createElement(InteractiveIframeHost, { portalContainer: null })),
      );
      expect(document.querySelector('iframe')).toBeNull();
      await act(async () =>
        root.render(createElement(InteractiveIframeHost, { portalContainer: portal })),
      );
      const frame = portal.querySelector('iframe');
      expect(frame).not.toBeNull();
      await act(async () =>
        root.render(createElement(InteractiveIframeHost, { portalContainer: portal })),
      );
      expect(portal.querySelector('iframe')).toBe(frame);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      portal.remove();
    }
  });

  it('flushes queued widget actions on the iframe load event', async () => {
    useInteractiveIframePool.setState({
      entries: {
        'scene-web': {
          srcDoc: '<div>Widget</div>',
          rect: { left: 0, top: 0, width: 960, height: 540 },
          clip: { left: 0, top: 0, width: 960, height: 540 },
          owner: 'test-owner',
          tick: 1,
        },
      },
      activeSceneId: 'scene-web',
      tick: 1,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(InteractiveIframeHost));
      await Promise.resolve();
    });

    const iframe = document.querySelector<HTMLIFrameElement>(
      'iframe[title="Interactive Scene scene-web"]',
    );
    expect(iframe?.contentWindow).toBeTruthy();
    const postMessage = vi.spyOn(iframe!.contentWindow!, 'postMessage');
    useWidgetIframeStore.setState((state) => ({
      readyByScene: { ...state.readyByScene, 'scene-web': false },
    }));
    useWidgetIframeStore.getState().getSendMessage('scene-web')?.('SET_WIDGET_STATE', {
      value: 42,
    });
    expect(postMessage).not.toHaveBeenCalled();

    await act(async () => {
      iframe!.dispatchEvent(new Event('load'));
    });
    expect(postMessage).toHaveBeenCalledWith({ type: 'SET_WIDGET_STATE', value: 42 }, '*');

    act(() => root.unmount());
    container.remove();
  });

  it('preserves widget actions queued before a StrictMode mount probe', async () => {
    useInteractiveIframePool.setState({
      entries: {
        'scene-web': {
          srcDoc: '<div>Widget</div>',
          rect: { left: 0, top: 0, width: 960, height: 540 },
          clip: { left: 0, top: 0, width: 960, height: 540 },
          owner: 'test-owner',
          tick: 1,
        },
      },
      activeSceneId: 'scene-web',
      tick: 1,
      reset: vi.fn(),
    });
    useWidgetIframeStore.getState().getSendMessage('scene-web')?.('SET_WIDGET_STATE', {
      value: 42,
    });
    const postMessage = vi.fn();
    const contentWindowSpy = vi
      .spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get')
      .mockReturnValue({ postMessage } as unknown as Window);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(InteractiveIframeHost)));
      await Promise.resolve();
    });

    const iframe = document.querySelector<HTMLIFrameElement>(
      'iframe[title="Interactive Scene scene-web"]',
    );
    expect(iframe?.contentWindow).toBeTruthy();

    await act(async () => {
      iframe!.dispatchEvent(new Event('load'));
    });

    expect(postMessage).toHaveBeenCalledWith({ type: 'SET_WIDGET_STATE', value: 42 }, '*');

    act(() => root.unmount());
    container.remove();
    contentWindowSpy.mockRestore();
  });

  it('shows the shared courseware instruction only while playback picking is armed', async () => {
    useInteractiveIframePool.setState({
      entries: {
        'scene-web': {
          srcDoc: '<div id="component">Component</div>',
          rect: { left: 0, top: 0, width: 960, height: 540 },
          clip: { left: 0, top: 0, width: 960, height: 540 },
          owner: 'test-owner',
          tick: 1,
        },
      },
      activeSceneId: 'scene-web',
      tick: 1,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderHost = async (active: boolean) => {
      await act(async () => {
        root.render(
          createElement(InteractiveIframeHost, {
            playbackPicker: { sceneId: 'scene-web', active },
            onPlaybackPick: vi.fn(),
            onPlaybackCancel: vi.fn(),
          }),
        );
        await Promise.resolve();
      });
    };

    await renderHost(true);
    expect(
      document.querySelector('[data-testid="interactive-element-pick-instruction"]')?.textContent,
    ).toBe('Click a courseware element · Esc to exit');

    await renderHost(false);
    expect(
      document.querySelector('[data-testid="interactive-element-pick-instruction"]'),
    ).toBeNull();

    act(() => root.unmount());
    container.remove();
  });

  it('gives playback stable-ID mode deterministic precedence over editor picking', () => {
    expect(resolveInteractivePickerMode(false, false)).toBeNull();
    expect(resolveInteractivePickerMode(true, false)).toBe('editor');
    expect(resolveInteractivePickerMode(false, true)).toBe('playback-stable-id');
    expect(resolveInteractivePickerMode(true, true)).toBe('playback-stable-id');
  });

  it('routes only one stable playback identity without writing iframe content to editor state', () => {
    const picks: unknown[] = [];
    const cancels: unknown[] = [];
    const playbackPick = {
      ...picked,
      mode: 'playback-stable-id',
      outerHTML: '<script>untrusted()</script>',
      text: 'untrusted live text',
    };

    expect(
      handlePlaybackInteractivePickerMessage(
        'scene-web',
        true,
        playbackPick,
        (pick) => picks.push(pick),
        () => cancels.push(true),
      ),
    ).toBe(true);
    expect(picks).toEqual([{ sceneId: 'scene-web', selector: '#cta' }]);
    expect(useElementRefsStore.getState().refs).toEqual([]);

    for (const selector of ['main > button', '#bad:id', `#a${'b'.repeat(127)}`]) {
      expect(
        handlePlaybackInteractivePickerMessage(
          'scene-web',
          true,
          { ...playbackPick, selector },
          (pick) => picks.push(pick),
          () => cancels.push(true),
        ),
      ).toBe(false);
    }
    expect(picks).toHaveLength(1);

    expect(
      handlePlaybackInteractivePickerMessage(
        'scene-web',
        true,
        {
          __maicInteractive: true,
          kind: 'element-picker-disarmed',
          mode: 'playback-stable-id',
        },
        (pick) => picks.push(pick),
        () => cancels.push(true),
      ),
    ).toBe(true);
    expect(cancels).toEqual([true]);
  });

  it('keeps editor and playback protocol modes isolated', () => {
    const picks: unknown[] = [];
    const cancels: unknown[] = [];
    expect(
      handlePlaybackInteractivePickerMessage(
        'scene-web',
        true,
        picked,
        (pick) => picks.push(pick),
        () => cancels.push(true),
      ),
    ).toBe(false);
    expect(
      handleInteractivePickerMessage(
        'scene-web',
        { ...picked, mode: 'playback-stable-id' },
        translate,
      ),
    ).toBe(false);
    expect(picks).toEqual([]);
    expect(cancels).toEqual([]);
  });

  it('ignores a forged pick while this iframe is not armed', () => {
    useElementRefsStore.getState().attachOwner('session-a');
    expect(handleInteractivePickerMessage('scene-web', picked, translate)).toBe(false);
    expect(useElementRefsStore.getState().refs).toEqual([]);
  });

  it('validates, bounds, and toggles a picked GenUI element while armed', () => {
    useElementRefsStore.getState().attachOwner('session-a');
    useCanvasStore.getState().setPickTarget({
      purpose: 'element-ref',
      stageId: 'stage-1',
      sceneId: 'scene-web',
      ownerSessionId: 'session-a',
    });
    const longPick = {
      ...picked,
      selector: `#${'s'.repeat(ELEMENT_REF_SELECTOR_MAX + 20)}`,
      outerHTML: `<div>${'h'.repeat(INTERACTIVE_OUTERHTML_MAX + 20)}</div>`,
      text: 't'.repeat(ELEMENT_SNAPSHOT_MAX + 20),
    };

    expect(handleInteractivePickerMessage('scene-web', longPick, translate)).toBe(true);
    const [ref] = useElementRefsStore.getState().refs;
    expect(ref).toMatchObject({ kind: 'interactive-element', stageId: 'stage-1' });
    if (ref?.kind !== 'interactive-element') throw new Error('missing interactive ref');
    expect(ref.selector).toHaveLength(ELEMENT_REF_SELECTOR_MAX);
    expect(ref.outerHTML).toHaveLength(INTERACTIVE_OUTERHTML_MAX);
    expect(ref.text).toHaveLength(ELEMENT_SNAPSHOT_MAX);

    expect(handleInteractivePickerMessage('scene-web', longPick, translate)).toBe(true);
    expect(useElementRefsStore.getState().refs).toEqual([]);
  });

  it('drops malformed fields and clears only the matching armed target on Escape', () => {
    useElementRefsStore.getState().attachOwner('session-a');
    useCanvasStore.getState().setPickTarget({
      purpose: 'element-ref',
      stageId: 'stage-1',
      sceneId: 'scene-web',
      ownerSessionId: 'session-a',
    });
    expect(handleInteractivePickerMessage('scene-web', { ...picked, selector: 7 }, translate)).toBe(
      false,
    );
    expect(useElementRefsStore.getState().refs).toEqual([]);

    expect(
      handleInteractivePickerMessage(
        'scene-web',
        { __maicInteractive: true, kind: 'element-picker-disarmed', mode: 'editor' },
        translate,
      ),
    ).toBe(true);
    expect(useCanvasStore.getState().pickTarget).toBeNull();
  });

  it('pauses kept-alive iframe media when leaving a scene and silences play callbacks while hidden', async () => {
    const srcDoc = `<!doctype html><html><head>${mediaBridgeScript('doc-1')}</head><body><video></video></body></html>`;
    useInteractiveIframePool.setState({
      entries: {
        'scene-media': {
          srcDoc,
          rect: { left: 0, top: 0, width: 960, height: 540 },
          clip: { left: 0, top: 0, width: 960, height: 540 },
          owner: 'test-owner',
          tick: 1,
        },
      },
      activeSceneId: 'scene-media',
      tick: 1,
    });

    const onMediaPlay = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(InteractiveIframeHost, { onMediaPlay }));
        await Promise.resolve();
      });

      const iframe = document.querySelector<HTMLIFrameElement>(
        'iframe[title="Interactive Scene scene-media"]',
      )!;
      expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-popups');
      const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage');

      // Active iframe forwards play notifications to the host.
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { type: 'maic:media:play:v1', documentId: 'doc-1' },
        }),
      );
      expect(onMediaPlay).toHaveBeenCalledTimes(1);

      // Explicit MEDIA_CONTROL command pauses active iframe media.
      useWidgetIframeStore.getState().sendMessageByScene['scene-media']?.(MEDIA_CONTROL, {});
      expect(postMessage).toHaveBeenCalledWith(
        { type: MEDIA_CONTROL, documentId: 'doc-1', action: 'pause' },
        '*',
      );
      postMessage.mockClear();

      // Leaving the scene keeps the iframe mounted but pauses its media and ignores further plays.
      await act(async () => {
        useInteractiveIframePool.setState({ activeSceneId: 'scene-other' });
        await Promise.resolve();
      });
      expect(postMessage).toHaveBeenCalledWith(
        { type: MEDIA_CONTROL, documentId: 'doc-1', action: 'pause' },
        '*',
      );

      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { type: 'maic:media:play:v1', documentId: 'doc-1' },
        }),
      );
      expect(onMediaPlay).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
