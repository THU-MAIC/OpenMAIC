import { create } from 'zustand';
import type { Whiteboard } from '@openmaic/dsl';
import { createSelectors } from '@/lib/utils/create-selectors';
import { defaultRichTextAttrs, type TextAttrs } from '@/lib/prosemirror/utils';
import type { CreatingElement, ShapeFormatPainter, TextFormatPainter } from '@/lib/types/edit';
import type { PercentageGeometry } from '@/lib/types/action';

/** Visual options for the classroom spotlight overlay. */
export interface SpotlightOptions {
  radius?: number;
  dimness?: number;
  transition?: number;
}

/** Visual options for highlighting one or more slide elements. */
export interface HighlightOverlayOptions {
  color?: string;
  opacity?: number;
  borderWidth?: number;
  animated?: boolean;
}

/** Visual options for the classroom laser pointer overlay. */
export interface LaserOptions {
  color?: string;
  duration?: number;
}

/** Canvas selection intent shared by the narration timeline and edit dock. */
export type PickTarget =
  | { purpose: 'cue'; stageId: string; sceneId: string; actionId: string; cueType: string }
  | {
      purpose: 'element-ref';
      stageId: string;
      sceneId: string;
      ownerSessionId: string;
    };

export interface RuntimeWhiteboardProjection {
  stageId: string;
  lastSeq: number | null;
  whiteboard: Whiteboard | null;
}

export type CanvasToolbarState = 'design' | 'ai' | 'elAnimation';

interface CanvasStateData {
  // Selection
  activeElementIdList: string[];
  handleElementId: string;
  activeGroupElementId: string;
  editingElementId: string;
  hiddenElementIdList: string[];

  // Teaching overlays and canvas picking
  spotlightElementId: string;
  spotlightOptions: SpotlightOptions | null;
  spotlightMode: 'pixel' | 'percentage';
  spotlightPercentageGeometry: PercentageGeometry | null;
  highlightedElementIds: string[];
  highlightOptions: HighlightOverlayOptions | null;
  laserElementId: string;
  laserOptions: LaserOptions | null;
  zoomTarget: { elementId: string; scale: number } | null;
  pickTarget: PickTarget | null;

  // Viewport geometry
  canvasScale: number;
  canvasPercentage: number;
  viewportSize: number;
  viewportRatio: number;
  canvasDragged: boolean;

  // Guides and chrome panels
  showRuler: boolean;
  gridLineSize: number;
  toolbarState: CanvasToolbarState;
  showSelectPanel: boolean;
  showSearchPanel: boolean;

  // Element creation and active editing
  creatingElement: CreatingElement | null;
  creatingCustomShape: boolean;
  isScaling: boolean;
  clipingImageElementId: string;
  richTextAttrs: TextAttrs;
  textFormatPainter: TextFormatPainter | null;
  shapeFormatPainter: ShapeFormatPainter | null;

  // Media playback
  playingVideoElementId: string;

  // Whiteboard state
  whiteboardOpen: boolean;
  whiteboardClearing: boolean;
  whiteboardManualVisibilityRevision: number;
  runtimeWhiteboardProjection: RuntimeWhiteboardProjection | null;
  runtimeWhiteboardProjectionGeneration: number;

  // Focus and table selection
  thumbnailsFocus: boolean;
  editorAreaFocus: boolean;
  disableHotkeys: boolean;
  selectedTableCells: string[];
}

interface CanvasStateActions {
  // Selection
  setActiveElementIdList: (ids: string[]) => void;
  setHandleElementId: (id: string) => void;
  setActiveGroupElementId: (id: string) => void;
  setEditingElementId: (id: string) => void;
  setHiddenElementIdList: (ids: string[]) => void;
  clearSelection: () => void;

  // Viewport
  setCanvasScale: (scale: number) => void;
  setCanvasPercentage: (percentage: number) => void;
  setViewportSize: (size: number) => void;
  setViewportRatio: (ratio: number) => void;
  setCanvasDragged: (dragged: boolean) => void;

  // Guides and chrome panels
  setRulerState: (show: boolean) => void;
  setGridLineSize: (size: number) => void;
  setToolbarState: (state: 'design' | 'ai') => void;
  setSelectPanelState: (show: boolean) => void;
  setSearchPanelState: (show: boolean) => void;

  // Element creation and active editing
  setCreatingElement: (element: CreatingElement | null) => void;
  setCreatingCustomShapeState: (creating: boolean) => void;
  setScalingState: (isScaling: boolean) => void;
  setClipingImageElementId: (id: string) => void;
  setRichtextAttrs: (attrs: TextAttrs) => void;
  setTextFormatPainter: (painter: TextFormatPainter | null) => void;
  setShapeFormatPainter: (painter: ShapeFormatPainter | null) => void;

  // Media playback
  playVideo: (elementId: string) => void;
  pauseVideo: () => void;

  // Whiteboard
  setWhiteboardOpen: (open: boolean) => void;
  setWhiteboardOpenManually: (open: boolean) => void;
  setWhiteboardClearing: (clearing: boolean) => void;
  beginRuntimeWhiteboardProjection: (stageId: string) => number;
  setRuntimeWhiteboardProjection: (projection: RuntimeWhiteboardProjection) => void;
  clearRuntimeWhiteboardProjection: () => void;

  // Focus and table selection
  setThumbnailsFocus: (focus: boolean) => void;
  setEditorAreaFocus: (focus: boolean) => void;
  setDisableHotkeysState: (disable: boolean) => void;
  setSelectedTableCells: (cells: string[]) => void;

  // Teaching overlays and canvas picking
  setSpotlight: (elementId: string, options?: SpotlightOptions) => void;
  clearSpotlight: () => void;
  setSpotlightPercentage: (
    elementId: string,
    geometry: PercentageGeometry,
    options?: SpotlightOptions,
  ) => void;
  setHighlight: (elementIds: string[], options?: HighlightOverlayOptions) => void;
  clearHighlight: () => void;
  setLaser: (elementId: string, options?: LaserOptions) => void;
  clearLaser: () => void;
  setPickTarget: (target: PickTarget | null) => void;
  setZoom: (elementId: string, scale: number) => void;
  clearZoom: () => void;
  clearAllEffects: () => void;

  // Lifecycle reset
  resetCanvasState: () => void;
}

type CanvasState = CanvasStateData & CanvasStateActions;

const DEFAULT_SPOTLIGHT_OPTIONS: Required<SpotlightOptions> = {
  radius: 200,
  dimness: 0.7,
  transition: 300,
};

const DEFAULT_HIGHLIGHT_OPTIONS: Required<HighlightOverlayOptions> = {
  color: '#ff6b6b',
  opacity: 0.3,
  borderWidth: 3,
  animated: true,
};

const DEFAULT_LASER_OPTIONS: Required<LaserOptions> = {
  color: '#ff0000',
  duration: 3000,
};

const CLEARED_EFFECTS: Pick<
  CanvasStateData,
  | 'spotlightElementId'
  | 'spotlightOptions'
  | 'spotlightMode'
  | 'spotlightPercentageGeometry'
  | 'highlightedElementIds'
  | 'highlightOptions'
  | 'laserElementId'
  | 'laserOptions'
  | 'zoomTarget'
  | 'pickTarget'
> = {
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
};

const INITIAL_CANVAS_STATE: CanvasStateData = {
  activeElementIdList: [],
  handleElementId: '',
  activeGroupElementId: '',
  editingElementId: '',
  hiddenElementIdList: [],

  canvasScale: 1,
  canvasPercentage: 90,
  viewportSize: 1000,
  viewportRatio: 0.5625,
  canvasDragged: false,

  showRuler: false,
  gridLineSize: 0,
  toolbarState: 'ai',
  showSelectPanel: false,
  showSearchPanel: false,

  creatingElement: null,
  creatingCustomShape: false,
  isScaling: false,
  clipingImageElementId: '',
  richTextAttrs: defaultRichTextAttrs,
  textFormatPainter: null,
  shapeFormatPainter: null,

  playingVideoElementId: '',

  whiteboardOpen: false,
  whiteboardClearing: false,
  whiteboardManualVisibilityRevision: 0,
  runtimeWhiteboardProjection: null,
  runtimeWhiteboardProjectionGeneration: 0,

  thumbnailsFocus: false,
  editorAreaFocus: false,
  disableHotkeys: false,
  selectedTableCells: [],

  ...CLEARED_EFFECTS,
};

const useCanvasStoreBase = create<CanvasState>((set, get) => ({
  ...INITIAL_CANVAS_STATE,

  // Selection
  setActiveElementIdList: (ids) =>
    set((state) => ({
      activeElementIdList: ids,
      handleElementId: ids.length === 1 ? ids[0] : ids.length === 0 ? '' : state.handleElementId,
      toolbarState: ids.length > 0 ? 'design' : state.toolbarState,
    })),

  setHandleElementId: (id) => set({ handleElementId: id }),
  setActiveGroupElementId: (id) => set({ activeGroupElementId: id }),
  setEditingElementId: (id) => set({ editingElementId: id }),
  setHiddenElementIdList: (ids) => set({ hiddenElementIdList: ids }),

  clearSelection: () =>
    set({
      activeElementIdList: [],
      handleElementId: '',
      activeGroupElementId: '',
      editingElementId: '',
    }),

  // Viewport
  setCanvasScale: (scale) => set({ canvasScale: scale }),
  setCanvasPercentage: (percentage) => set({ canvasPercentage: percentage }),
  setViewportSize: (size) => set({ viewportSize: size }),
  setViewportRatio: (ratio) => set({ viewportRatio: ratio }),
  setCanvasDragged: (dragged) => set({ canvasDragged: dragged }),

  // Guides and chrome panels
  setRulerState: (show) => set({ showRuler: show }),
  setGridLineSize: (size) => set({ gridLineSize: size }),
  setToolbarState: (toolbarState) => set({ toolbarState }),
  setSelectPanelState: (show) => set({ showSelectPanel: show }),
  setSearchPanelState: (show) => set({ showSearchPanel: show }),

  // Element creation and active editing
  setCreatingElement: (element) => set({ creatingElement: element }),
  setCreatingCustomShapeState: (creating) => set({ creatingCustomShape: creating }),
  setScalingState: (isScaling) => set({ isScaling }),
  setClipingImageElementId: (id) => set({ clipingImageElementId: id }),
  setRichtextAttrs: (attrs) => set({ richTextAttrs: attrs }),
  setTextFormatPainter: (painter) => set({ textFormatPainter: painter }),
  setShapeFormatPainter: (painter) => set({ shapeFormatPainter: painter }),

  // Media playback
  playVideo: (elementId) => set({ playingVideoElementId: elementId }),
  pauseVideo: () => set({ playingVideoElementId: '' }),

  // Whiteboard
  setWhiteboardOpen: (open) => set({ whiteboardOpen: open }),
  setWhiteboardOpenManually: (open) =>
    set((state) => ({
      whiteboardOpen: open,
      whiteboardManualVisibilityRevision: state.whiteboardManualVisibilityRevision + 1,
    })),
  setWhiteboardClearing: (clearing) => set({ whiteboardClearing: clearing }),
  beginRuntimeWhiteboardProjection: (stageId) => {
    const nextGeneration = get().runtimeWhiteboardProjectionGeneration + 1;
    set((state) => ({
      runtimeWhiteboardProjectionGeneration: nextGeneration,
      ...(state.runtimeWhiteboardProjection?.stageId === stageId
        ? {}
        : { runtimeWhiteboardProjection: null }),
    }));
    return nextGeneration;
  },
  setRuntimeWhiteboardProjection: (projection) => set({ runtimeWhiteboardProjection: projection }),
  clearRuntimeWhiteboardProjection: () =>
    set((state) => ({
      runtimeWhiteboardProjection: null,
      runtimeWhiteboardProjectionGeneration: state.runtimeWhiteboardProjectionGeneration + 1,
    })),

  // Focus and table selection
  setThumbnailsFocus: (focus) => set({ thumbnailsFocus: focus }),
  setEditorAreaFocus: (focus) => set({ editorAreaFocus: focus }),
  setDisableHotkeysState: (disable) => set({ disableHotkeys: disable }),
  setSelectedTableCells: (cells) => set({ selectedTableCells: cells }),

  // Teaching overlays and canvas picking
  setSpotlight: (elementId, options = {}) =>
    set({
      spotlightElementId: elementId,
      spotlightMode: 'pixel',
      spotlightOptions: { ...DEFAULT_SPOTLIGHT_OPTIONS, ...options },
      spotlightPercentageGeometry: null,
    }),

  setSpotlightPercentage: (elementId, geometry, options = {}) =>
    set({
      spotlightElementId: elementId,
      spotlightMode: 'percentage',
      spotlightPercentageGeometry: geometry,
      spotlightOptions: {
        dimness: DEFAULT_SPOTLIGHT_OPTIONS.dimness,
        transition: DEFAULT_SPOTLIGHT_OPTIONS.transition,
        ...options,
      },
    }),

  clearSpotlight: () =>
    set({
      spotlightElementId: '',
      spotlightOptions: null,
      spotlightMode: 'pixel',
      spotlightPercentageGeometry: null,
    }),

  setHighlight: (elementIds, options = {}) =>
    set({
      highlightedElementIds: elementIds,
      highlightOptions: { ...DEFAULT_HIGHLIGHT_OPTIONS, ...options },
    }),

  clearHighlight: () =>
    set({
      highlightedElementIds: [],
      highlightOptions: null,
    }),

  setLaser: (elementId, options = {}) =>
    set({
      laserElementId: elementId,
      laserOptions: { ...DEFAULT_LASER_OPTIONS, ...options },
    }),

  clearLaser: () =>
    set({
      laserElementId: '',
      laserOptions: null,
    }),

  setPickTarget: (target) => set({ pickTarget: target }),

  setZoom: (elementId, scale) => set({ zoomTarget: { elementId, scale } }),

  clearZoom: () => set({ zoomTarget: null }),

  clearAllEffects: () =>
    // Keep playingVideoElementId intact so visual effect timers never stop active playback.
    set({ ...CLEARED_EFFECTS }),

  // Lifecycle reset
  resetCanvasState: () =>
    set((state) => ({
      ...INITIAL_CANVAS_STATE,
      // Preserve host-owned viewport dimensions and whiteboard projection continuity.
      canvasPercentage: state.canvasPercentage,
      viewportSize: state.viewportSize,
      viewportRatio: state.viewportRatio,
      runtimeWhiteboardProjection: state.runtimeWhiteboardProjection,
      runtimeWhiteboardProjectionGeneration: state.runtimeWhiteboardProjectionGeneration,
      whiteboardManualVisibilityRevision: state.whiteboardManualVisibilityRevision,
    })),
}));

/** Zustand canvas editor UI store with generated `.use.<field>()` selectors. */
export const useCanvasStore = createSelectors(useCanvasStoreBase);
