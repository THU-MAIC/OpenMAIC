'use client';

import { useCallback, useContext, useMemo } from 'react';
import { SlideRendererProvider } from '@openmaic/renderer';
import type { Selection } from '@openmaic/editor/react';
import {
  EditableSlideCanvasWithUI,
  type EditorHostCapabilities,
  type EditorTranslate,
  type InsertToolbarItem,
} from '@openmaic/editor/ui';
import type { EditorTransaction } from '@openmaic/editor/core';
import { InsertToolbarSlot } from '@/components/edit/EditShell/FloatingInsertToolbar';
import { useResolvedSlide } from '@/components/slide-renderer/use-resolved-slide';
import { createElementId } from '@/lib/edit/element-id';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useCanvasStore } from '@/lib/store/canvas';
import { registerSlideTextFlush } from '@/lib/store/stage';
import { useSyncCanvasViewportFromSlide } from '@/lib/store/sync-canvas-viewport';
import { AnchoredTextBar } from './AnchoredTextBar';
import './classroom-editor.css';
import { EDITABLE_ELEMENT_ID_PREFIX } from './renderer-element-dom';
import { useSlideEditSession } from './slide-edit-session';
import { useResolvedSlideContent } from './use-slide-surface';

export function RendererEditorCanvas() {
  useSyncCanvasViewportFromSlide();
  const toolbarSlot = useContext(InsertToolbarSlot);
  const renderInsertToolbar = (items: readonly InsertToolbarItem[]) =>
    toolbarSlot?.(
      items.map(({ renderPopover, onInvoke, ...item }) => ({
        ...item,
        onInvoke: () => onInvoke?.(),
        popoverContent: renderPopover,
      })),
    );
  const { locale, t } = useI18n();
  const content = useResolvedSlideContent();
  const slide = useResolvedSlide(content.canvas);
  const activeElementIds = useCanvasStore.use.activeElementIdList();
  const hiddenElementIds = useCanvasStore.use.hiddenElementIdList();
  const editingElementId = useCanvasStore.use.editingElementId();
  const pickTarget = useCanvasStore.use.pickTarget();
  const setActiveElementIdList = useCanvasStore.use.setActiveElementIdList();
  const setEditingElementId = useCanvasStore.use.setEditingElementId();
  const canvasPercentage = useCanvasStore.use.canvasPercentage();
  const setCanvasScale = useCanvasStore.use.setCanvasScale();
  const sceneId = useSlideEditSession.getState().sceneId;

  const selection = useMemo<Selection>(() => {
    const editingId =
      editingElementId &&
      activeElementIds.includes(editingElementId) &&
      content.canvas.elements.some((element) => element.id === editingElementId)
        ? editingElementId
        : undefined;
    return {
      elementIds: activeElementIds,
      primaryId: activeElementIds[0],
      editingId,
    };
  }, [activeElementIds, content.canvas.elements, editingElementId]);

  const handleSelectionChange = useCallback(
    (next: Selection) => {
      if (!sceneId || useSlideEditSession.getState().sceneId !== sceneId) return;
      setActiveElementIdList([...next.elementIds]);
      setEditingElementId(next.editingId ?? '');
    },
    [sceneId, setActiveElementIdList, setEditingElementId],
  );

  const applyTransaction = useCallback(
    (transaction: EditorTransaction) => {
      if (!sceneId) return;
      useSlideEditSession.getState().applyTransactionForScene(sceneId, transaction);
    },
    [sceneId],
  );

  const translateEditor = useCallback<EditorTranslate>(
    (key, params, defaultMessage) =>
      t(`edit.${key}`, { ...(params ?? {}), defaultValue: defaultMessage }),
    [t],
  );

  const host = useMemo<EditorHostCapabilities>(
    () => ({
      locale,
      translate: translateEditor,
      createElementId,
      // Do not issue new authorizations until old writers have been isolated.
      textSizing: 'fixed',
      shortcutsEnabled: !pickTarget,
    }),
    [locale, pickTarget, translateEditor],
  );

  return (
    <SlideRendererProvider slide={slide} classroomSizing>
      <EditableSlideCanvasWithUI
        slide={slide}
        documentSlide={content.canvas}
        host={host}
        registerTextFlush={registerSlideTextFlush}
        selection={selection}
        onSelectionChange={handleSelectionChange}
        onTransaction={applyTransaction}
        canvasPercentage={canvasPercentage}
        onScaleChange={setCanvasScale}
        elementIdPrefix={EDITABLE_ELEMENT_ID_PREFIX}
        hiddenElementIds={hiddenElementIds}
        className="classroom-slide-editor"
        renderTextToolbar={(toolbar) => (
          <AnchoredTextBar editingElementId={toolbar.elementId} toolbar={toolbar} />
        )}
        renderInsertToolbar={toolbarSlot ? renderInsertToolbar : undefined}
        snapping
      />
    </SlideRendererProvider>
  );
}
