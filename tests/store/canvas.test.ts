import { afterEach, describe, expect, it } from 'vitest';
import { useCanvasStore } from '@/lib/store/canvas';

afterEach(() => {
  const store = useCanvasStore.getState();
  store.clearRuntimeWhiteboardProjection();
  store.setCanvasPercentage(90);
  store.setViewportSize(1000);
  store.setViewportRatio(0.5625);
  store.resetCanvasState();
});

describe('useCanvasStore', () => {
  it('updates handleElementId and toolbarState when active selection changes', () => {
    const store = useCanvasStore.getState();

    store.setActiveElementIdList(['el-1']);
    expect(useCanvasStore.getState().activeElementIdList).toEqual(['el-1']);
    expect(useCanvasStore.getState().handleElementId).toBe('el-1');
    expect(useCanvasStore.getState().toolbarState).toBe('design');

    store.setActiveElementIdList(['el-1', 'el-2']);
    expect(useCanvasStore.getState().activeElementIdList).toEqual(['el-1', 'el-2']);
    expect(useCanvasStore.getState().handleElementId).toBe('el-1');

    store.setActiveElementIdList([]);
    expect(useCanvasStore.getState().handleElementId).toBe('');

    store.setActiveElementIdList(['el-3']);
    store.setActiveGroupElementId('grp-1');
    store.setEditingElementId('el-3');
    store.clearSelection();
    expect(useCanvasStore.getState()).toMatchObject({
      activeElementIdList: [],
      handleElementId: '',
      activeGroupElementId: '',
      editingElementId: '',
    });
  });

  it('manages teaching effects and preserves video playback during clearAllEffects', () => {
    const store = useCanvasStore.getState();

    store.playVideo('vid-1');
    store.setSpotlight('el-1', { radius: 120 });
    expect(useCanvasStore.getState().spotlightMode).toBe('pixel');
    expect(useCanvasStore.getState().spotlightOptions).toEqual({
      radius: 120,
      dimness: 0.7,
      transition: 300,
    });

    store.setSpotlightPercentage('el-2', {
      x: 10,
      y: 20,
      w: 30,
      h: 40,
      centerX: 25,
      centerY: 40,
    });
    expect(useCanvasStore.getState().spotlightMode).toBe('percentage');
    expect(useCanvasStore.getState().spotlightPercentageGeometry).toEqual({
      x: 10,
      y: 20,
      w: 30,
      h: 40,
      centerX: 25,
      centerY: 40,
    });

    store.setHighlight(['el-1', 'el-2'], { color: '#00ff00' });
    store.setLaser('el-3');
    store.setZoom('el-4', 1.5);
    store.setPickTarget({
      purpose: 'element-ref',
      stageId: 'stage-1',
      sceneId: 'scene-1',
      ownerSessionId: 'session-1',
    });

    store.clearAllEffects();
    expect(useCanvasStore.getState()).toMatchObject({
      spotlightElementId: '',
      spotlightOptions: null,
      spotlightMode: 'pixel',
      spotlightPercentageGeometry: null,
      highlightedElementIds: [],
      highlightOptions: null,
      laserElementId: '',
      laserOptions: null,
      zoomTarget: null,
      pickTarget: null,
      playingVideoElementId: 'vid-1',
    });
  });

  it('tracks runtime whiteboard projection generations and preserves host viewport on reset', () => {
    const store = useCanvasStore.getState();
    const initialRev = store.whiteboardManualVisibilityRevision;

    store.setWhiteboardOpenManually(true);
    expect(useCanvasStore.getState().whiteboardOpen).toBe(true);
    expect(useCanvasStore.getState().whiteboardManualVisibilityRevision).toBe(initialRev + 1);

    const gen1 = store.beginRuntimeWhiteboardProjection('stage-a');
    store.setRuntimeWhiteboardProjection({ stageId: 'stage-a', lastSeq: 3, whiteboard: null });

    const gen2 = store.beginRuntimeWhiteboardProjection('stage-a');
    expect(gen2).toBe(gen1 + 1);
    expect(useCanvasStore.getState().runtimeWhiteboardProjection?.stageId).toBe('stage-a');

    const gen3 = store.beginRuntimeWhiteboardProjection('stage-b');
    expect(gen3).toBe(gen2 + 1);
    expect(useCanvasStore.getState().runtimeWhiteboardProjection).toBeNull();

    store.setRuntimeWhiteboardProjection({ stageId: 'stage-b', lastSeq: 5, whiteboard: null });
    store.setCanvasPercentage(100);
    store.setViewportSize(1280);
    store.setViewportRatio(0.75);
    store.setActiveElementIdList(['el-9']);
    store.setRulerState(true);

    store.resetCanvasState();

    expect(useCanvasStore.getState()).toMatchObject({
      activeElementIdList: [],
      showRuler: false,
      canvasPercentage: 100,
      viewportSize: 1280,
      viewportRatio: 0.75,
      runtimeWhiteboardProjection: { stageId: 'stage-b', lastSeq: 5, whiteboard: null },
      runtimeWhiteboardProjectionGeneration: gen3,
      whiteboardManualVisibilityRevision: initialRev + 1,
    });
  });
});
