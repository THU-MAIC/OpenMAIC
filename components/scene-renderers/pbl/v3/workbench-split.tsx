'use client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Group,
  Panel,
  Separator,
  usePanelRef,
  type PanelImperativeHandle,
} from 'react-resizable-panels';
import { useI18n } from '@/lib/hooks/use-i18n';
import { FloatingWindow } from '@/components/ui/floating-window';
import {
  CONVERSATION_MIN_HEIGHT,
  companionFaceSize,
  companionRestAnchor,
  initialConversationWindow,
  placeCompanionWindow,
  placeWindowCompanion,
  restoreCompanionWindow,
  resizeCompanionWindow,
  type CompanionLayout,
  type CompanionAnchor,
} from './companion-placement';

const STACKED_EDITOR_HEIGHT = 350;
const STACKED_PREVIEW_HEIGHT = 380;
const STACKED_ASSISTANT_HEIGHT = 400;
const DIVIDER_SIZE = 4;
const FOUR_STAGE_EDITOR_SHARE = 40;

function displayAttachment(frame: HTMLDivElement, layout: CompanionLayout) {
  const { face, pane, corner, size } = layout;
  frame.dataset.faceX = corner.horizontal;
  frame.dataset.faceY = corner.vertical;
  // The frame follows the pane. Its face can extend outside without capturing the gap.
  frame.style.setProperty('--pbl-pane-x', '0px');
  frame.style.setProperty('--pbl-pane-y', '0px');
  frame.style.setProperty('--pbl-pane-width', `${pane.width}px`);
  frame.style.setProperty('--pbl-pane-height', `${pane.height}px`);
  frame.style.setProperty('--pbl-face-x', `${face.x - pane.x}px`);
  frame.style.setProperty('--pbl-face-y', `${face.y - pane.y}px`);
  frame.style.setProperty('--pbl-face-size', `${size}px`);
  return pane;
}

/** Measure the visible top row in workbench coordinates. Stacked panes further down
 * have their own toolbar when scrolled to the top of the viewport. */
function companionContentTop(split: HTMLElement, panes: HTMLElement[]) {
  const viewport = split.getBoundingClientRect();
  if (!viewport.height || !split.clientHeight) return 0;
  const visible = panes
    .map((pane) => ({ pane, rect: pane.getBoundingClientRect() }))
    .filter(
      ({ rect }) =>
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > viewport.top &&
        rect.top < viewport.bottom,
    );
  if (!visible.length) return 0;
  const firstRow = Math.max(viewport.top, Math.min(...visible.map(({ rect }) => rect.top)));
  let bottom = viewport.top;
  for (const { pane, rect } of visible) {
    if (rect.top > firstRow + 1) continue;
    for (const header of pane.querySelectorAll('[data-companion-toolbar]')) {
      const box = header.getBoundingClientRect();
      if (box.width && box.height) bottom = Math.max(bottom, box.bottom);
    }
  }
  if (bottom <= viewport.top) return 0;
  return Math.min(
    split.clientHeight,
    Math.ceil(((bottom - viewport.top) * split.clientHeight) / viewport.height) + 8,
  );
}

// A saved horizontal share can fall below the vertical minimum and collapse again.
function expandPanel(panel: PanelImperativeHandle | null, stackedHeight: number | false) {
  if (stackedHeight && panel?.isCollapsed()) panel.resize(stackedHeight);
  else panel?.expand();
}

function initialFullAssistant({ width, height }: { width: number; height: number }) {
  const inset = width < 500 ? 6 : 14;
  const w = Math.min(492, width - 2 * inset);
  const h = Math.min(736, height - 2 * inset);
  return { x: width - w - inset, y: height - h - inset, width: w, height: h };
}

export function WorkbenchSplit({
  workspace,
  assistant,
  application,
  preferLargerPreview = false,
  showApplication = false,
  onCollapseApplication,
  onCollapseWorkspace,
  onCollapseAssistant,
  showWorkspace = true,
  showAssistant = true,
  assistantWindow = false,
  keepAssistantMounted = false,
  assistantWindowKey,
  floatingFace,
  faceAnchor = null,
  hasFaceFooter = true,
  onFacePlaced,
  overlay,
}: {
  workspace: ReactNode;
  assistant: ReactNode;
  application?: ReactNode;
  preferLargerPreview?: boolean;
  showApplication?: boolean;
  onCollapseApplication?: () => void;
  onCollapseWorkspace?: () => void;
  onCollapseAssistant?: () => void;
  showWorkspace?: boolean;
  showAssistant?: boolean;
  /** Show the assistant as a movable window over the work area instead of a docked panel. */
  assistantWindow?: boolean;
  /** One live conversation owns its scroll position, form controls and history across layouts. */
  keepAssistantMounted?: boolean;
  /** Where the moved window remembers its place, so each project opens where it was left. */
  assistantWindowKey?: string;
  floatingFace?: ReactNode;
  faceAnchor?: CompanionAnchor | null;
  hasFaceFooter?: boolean;
  onFacePlaced?: (anchor: CompanionAnchor) => void;
  /** Floating layers over the whole workbench: the explanation board, the companion. */
  overlay?: ReactNode;
}) {
  const attachment = useRef<CompanionLayout | null>(null);
  const assistantInPanel = showAssistant && !assistantWindow;
  const assistantInWindow = showAssistant && assistantWindow;
  showAssistant = assistantInPanel;
  const hasApplication = !!application;
  const appVisible = hasApplication && showApplication;
  const workAreaVisible = showWorkspace || appVisible;
  const [compact, setCompact] = useState(false);
  const useFourStageDesktopSplit = preferLargerPreview && !compact;
  const editorShare = useFourStageDesktopSplit ? FOUR_STAGE_EDITOR_SHARE : 58.6;
  const desktopAssistantMinimum = useFourStageDesktopSplit ? '352px' : '20%';
  const chosenEditorShare = useRef(FOUR_STAGE_EDITOR_SHARE);
  const [narrow, setNarrow] = useState(false);
  const dockSlot = useRef<HTMLDivElement>(null);
  const windowSlot = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  // This slot stays mounted while floating, docked or collapsed. Its ref owns a single
  // portal container, including across Strict Mode's attach/detach checks.
  const attachWindowSlot = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return;
    windowSlot.current = slot;
    const node = slot.ownerDocument.createElement('div');
    node.className = 'h-full min-h-0';
    setHost(node);
    return () => {
      node.remove();
      windowSlot.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    const node = host;
    const target = assistantInPanel ? dockSlot.current : windowSlot.current;
    if (!keepAssistantMounted || !node || !target) return;
    if (node.parentNode === target) return;
    const focused = node.contains(document.activeElement) ? document.activeElement : null;
    // moveBefore retains focus and selection on browsers with state-preserving DOM moves.
    if (node.isConnected && 'moveBefore' in target && typeof target.moveBefore === 'function')
      target.moveBefore(node, null);
    else {
      target.appendChild(node);
      if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    }
  }, [assistantInPanel, host, keepAssistantMounted]);
  // At tablet width the editor and preview share the left column. The assistant keeps
  // its own viewport. On phones the dock uses the available height below a small preview.
  const boundedDock = keepAssistantMounted && compact && showAssistant;
  const verticalOuter = compact && (!boundedDock || narrow);
  const visiblePanels = Number(showWorkspace) + Number(showAssistant) + Number(appVisible);
  const stacked = compact && visiblePanels > 1 && !boundedDock;
  const workAreaHeight =
    (showWorkspace ? STACKED_EDITOR_HEIGHT : 0) +
    (appVisible ? STACKED_PREVIEW_HEIGHT : 0) +
    (showWorkspace && appVisible ? DIVIDER_SIZE : 0);
  const restoreStackedSizes = compact && !boundedDock;
  const stackHeight =
    workAreaHeight +
    (showAssistant ? STACKED_ASSISTANT_HEIGHT : 0) +
    (workAreaVisible && showAssistant ? DIVIDER_SIZE : 0);
  const workAreaPanel = usePanelRef(),
    workspacePanel = usePanelRef(),
    assistantPanel = usePanelRef(),
    applicationPanel = usePanelRef();
  const syncWorkAreaVisibility = useCallback(
    (inPixels: number) => {
      // A zero-sized outer panel cannot retain an inner resize. Reapply visibility
      // when the outer panel regains size without remounting its editor or iframe.
      if (!inPixels) return;
      if (useFourStageDesktopSplit && showWorkspace && appVisible) {
        // expand() can restore a single-pane width or a previous vertical height.
        // Only a user resize of the two desktop panes overrides their default ratio.
        workspacePanel.current?.resize(`${chosenEditorShare.current}%`);
        return;
      }
      if (showWorkspace)
        expandPanel(workspacePanel.current, restoreStackedSizes && STACKED_EDITOR_HEIGHT);
      if (appVisible)
        expandPanel(applicationPanel.current, restoreStackedSizes && STACKED_PREVIEW_HEIGHT);
      if (!showWorkspace) workspacePanel.current?.collapse();
      if (!appVisible) applicationPanel.current?.collapse();
    },
    [
      useFourStageDesktopSplit,
      restoreStackedSizes,
      showWorkspace,
      appVisible,
      workspacePanel,
      applicationPanel,
    ],
  );
  useEffect(() => {
    syncWorkAreaVisibility(workAreaPanel.current?.getSize().inPixels ?? 0);
  }, [compact, syncWorkAreaVisibility, workAreaPanel]);
  useEffect(() => {
    if (!showAssistant) assistantPanel.current?.collapse();
    else if (boundedDock && assistantPanel.current?.isCollapsed())
      assistantPanel.current.resize(narrow ? '76%' : '48%');
    else expandPanel(assistantPanel.current, restoreStackedSizes && STACKED_ASSISTANT_HEIGHT);
  }, [boundedDock, narrow, restoreStackedSizes, showAssistant, assistantPanel]);
  // Switching axes can clamp a visible panel to zero under the new constraints.
  useEffect(() => {
    if (workAreaVisible) expandPanel(workAreaPanel.current, restoreStackedSizes && workAreaHeight);
    else workAreaPanel.current?.collapse();
  }, [restoreStackedSizes, workAreaVisible, workAreaPanel, workAreaHeight]);
  const ref = useRef<HTMLDivElement>(null);
  const companionArea = useRef<HTMLDivElement>(null);
  const contentInset = useRef(0);
  const withFloatingFace = !!floatingFace;
  useLayoutEffect(() => {
    const split = ref.current;
    const area = companionArea.current;
    const scroller = split?.firstElementChild;
    if (!withFloatingFace || !split || !scroller || !area) return;
    let panes: HTMLElement[] = [];
    const measure = () => {
      contentInset.current = companionContentTop(split, panes);
      area.style.setProperty('--pbl-companion-content-top', `${contentInset.current}px`);
    };
    const sizes = new ResizeObserver(measure);
    const connect = () => {
      sizes.disconnect();
      sizes.observe(split);
      panes = Array.from(scroller.querySelectorAll<HTMLElement>('[data-companion-pane]')).filter(
        (pane) => (pane.dataset.companionPane === 'workspace' ? showWorkspace : appVisible),
      );
      for (const pane of panes) {
        sizes.observe(pane);
        for (const toolbar of pane.querySelectorAll('[data-companion-toolbar]'))
          sizes.observe(toolbar);
      }
      measure();
    };
    connect();
    // Preview documents and IDE management controls can mount after the shell.
    const changes = new MutationObserver((records) => {
      const affected = records.some((record) =>
        [...record.addedNodes, ...record.removedNodes].some(
          (node) =>
            node instanceof Element &&
            (node.matches('[data-companion-pane], [data-companion-toolbar]') ||
              node.querySelector('[data-companion-pane], [data-companion-toolbar]')),
        ),
      );
      if (affected) connect();
    });
    changes.observe(scroller, { childList: true, subtree: true });
    scroller.addEventListener('scroll', measure);
    return () => {
      changes.disconnect();
      sizes.disconnect();
      scroller.removeEventListener('scroll', measure);
      contentInset.current = 0;
      area.style.removeProperty('--pbl-companion-content-top');
    };
  }, [withFloatingFace, showWorkspace, appVisible]);
  const { t } = useI18n();
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      setCompact(entry!.contentRect.width < (appVisible ? 1040 : 560));
      setNarrow(entry!.contentRect.width < 660);
    });
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, [appVisible]);
  const outerSeparator = verticalOuter
    ? 'h-1 bg-border hover:bg-primary'
    : 'w-1 bg-border hover:bg-primary';
  const separator = compact ? 'h-1 bg-border hover:bg-primary' : 'w-1 bg-border hover:bg-primary';
  return (
    <div
      ref={ref}
      className="relative min-h-0 flex-1 overflow-auto"
      data-testid="pbl-workbench-split"
    >
      <div data-testid="pbl-workbench-viewport" className="h-full min-h-0 overflow-auto">
        <Group
          orientation={verticalOuter ? 'vertical' : 'horizontal'}
          style={{ height: stacked ? stackHeight : '100%', minHeight: stacked ? stackHeight : 0 }}
          onLayoutChanged={(layout, meta) => {
            if (!meta.isUserInteraction) return;
            if (layout['work-area'] === 0) {
              if (showWorkspace) onCollapseWorkspace?.();
              if (appVisible) onCollapseApplication?.();
            }
            if (layout.assistant === 0 && showAssistant) onCollapseAssistant?.();
          }}
        >
          {/* The outer divider always borders the visible work area and assistant.
            Keeping the application in its own inner group preserves its iframe. */}
          <Panel
            id="work-area"
            panelRef={workAreaPanel}
            onResize={(size) => syncWorkAreaVisibility(size.inPixels)}
            collapsible
            defaultSize="55%"
            minSize={stacked ? `${workAreaHeight}px` : boundedDock ? '12%' : compact ? 0 : '30%'}
            className="h-full min-w-0"
          >
            <Group
              orientation={compact ? 'vertical' : 'horizontal'}
              onLayoutChanged={(layout, meta) => {
                if (!meta.isUserInteraction) return;
                if (useFourStageDesktopSplit && layout.workspace > 0 && layout.application > 0)
                  chosenEditorShare.current = layout.workspace;
                if (showWorkspace && layout.workspace === 0) onCollapseWorkspace?.();
                if (appVisible && layout.application === 0) onCollapseApplication?.();
              }}
            >
              <Panel
                id="workspace"
                groupResizeBehavior={
                  hasApplication && !compact && !preferLargerPreview
                    ? 'preserve-pixel-size'
                    : 'preserve-relative-size'
                }
                panelRef={workspacePanel}
                collapsible
                defaultSize={hasApplication ? `${editorShare}%` : '100%'}
                minSize={stacked ? STACKED_EDITOR_HEIGHT : compact ? 0 : '40%'}
                className="h-full min-w-0"
              >
                {workspace}
              </Panel>
              {application && (
                <>
                  <Separator
                    aria-label={t('pblV3.ide.resize')}
                    disabled={!appVisible || !showWorkspace}
                    className={!appVisible || !showWorkspace ? 'hidden' : separator}
                  />
                  <Panel
                    id="application"
                    panelRef={applicationPanel}
                    collapsible
                    defaultSize={`${100 - editorShare}%`}
                    minSize={stacked ? STACKED_PREVIEW_HEIGHT : compact ? 0 : '35%'}
                    className="h-full min-w-0"
                  >
                    {application}
                  </Panel>
                </>
              )}
            </Group>
          </Panel>
          <Separator
            aria-label={t('pblV3.ide.resize')}
            disabled={!workAreaVisible || !showAssistant}
            className={!workAreaVisible || !showAssistant ? 'hidden' : outerSeparator}
          />
          <Panel
            id="assistant"
            panelRef={assistantPanel}
            collapsible
            defaultSize="45%"
            minSize={
              boundedDock
                ? narrow
                  ? '62%'
                  : '40%'
                : stacked
                  ? STACKED_ASSISTANT_HEIGHT
                  : compact
                    ? 0
                    : desktopAssistantMinimum
            }
            className="h-full min-w-0"
          >
            {keepAssistantMounted ? (
              <div ref={dockSlot} className="h-full min-h-0" />
            ) : (
              assistantInPanel && assistant
            )}
          </Panel>
        </Group>
      </div>
      <div
        ref={companionArea}
        data-companion-area
        className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
      >
        {overlay}
        {(assistantInWindow || keepAssistantMounted) && (
          <div
            className={withFloatingFace ? 'pbl-companion-content' : 'contents'}
            data-companion-content={withFloatingFace ? '' : undefined}
          >
            <FloatingWindow
              testId={assistantInWindow ? 'pbl-assistant-window' : undefined}
              minWidth={floatingFace ? 280 : 340}
              resizeFrameClassName={floatingFace ? 'pbl-floating-edges' : undefined}
              positionKey={hasFaceFooter ? 'footer' : 'face'}
              positionOnOpen={
                floatingFace && assistantInWindow
                  ? (area, saved, frame, opening) => {
                      const last = attachment.current;
                      const lastChoice = frame.hasAttribute('data-companion-home')
                        ? null
                        : last?.anchor;
                      const anchor = opening
                        ? (faceAnchor ?? lastChoice)
                        : (lastChoice ?? faceAnchor);
                      const home = !anchor && !saved;
                      frame.toggleAttribute('data-companion-home', home);
                      const target = home ? companionRestAnchor(area.width, hasFaceFooter) : anchor;
                      if (
                        last &&
                        last.area.width === area.width &&
                        last.area.height === area.height &&
                        target?.right === last.anchor.right &&
                        target.bottom === last.anchor.bottom
                      )
                        return displayAttachment(frame, last);
                      // Saved rectangles use the original whole-workbench coordinates.
                      const local = saved ? { ...saved, y: saved.y - contentInset.current } : null;
                      const next = restoreCompanionWindow(area, local, target ?? null);
                      attachment.current = next;
                      return displayAttachment(frame, next);
                    }
                  : undefined
              }
              startAttachedGesture={(handle, frame) => {
                const start = attachment.current;
                if (!floatingFace || !assistantInWindow || !start) return;
                return (area, proposed, dx, dy) => {
                  frame.removeAttribute('data-companion-home');
                  const corner = attachment.current?.corner;
                  const expectedFace = { x: start.face.x + dx, y: start.face.y + dy };
                  const preferred = { ...start.pane, ...start.preferred };
                  let next: CompanionLayout;
                  if (handle === 'avatar') {
                    const size = companionFaceSize(area);
                    next = placeCompanionWindow(
                      area,
                      preferred,
                      {
                        right: area.width - size - expectedFace.x,
                        bottom: area.height - size - expectedFace.y,
                      },
                      corner,
                    );
                  } else if (handle === 'title') {
                    next = placeWindowCompanion(area, proposed, preferred, corner, expectedFace);
                  } else {
                    next = resizeCompanionWindow(area, proposed, start, handle);
                  }
                  attachment.current = next;
                  return displayAttachment(frame, next);
                };
              }}
              onPlacementCommit={() => {
                if (!floatingFace || !assistantInWindow || !attachment.current) return;
                const { anchor, pane, preferred } = attachment.current;
                onFacePlaced?.(anchor);
                return {
                  ...pane,
                  y: pane.y + contentInset.current,
                  width: preferred.width,
                  height: preferred.height,
                };
              }}
              minHeight={floatingFace ? 240 : CONVERSATION_MIN_HEIGHT}
              followBoundsUntilMoved={keepAssistantMounted}
              initial={keepAssistantMounted ? initialFullAssistant : initialConversationWindow}
              storageKey={assistantWindowKey}
              className={`z-[35] max-h-full max-w-full ${floatingFace ? 'pbl-companion-frame' : 'overflow-hidden rounded-2xl border bg-background shadow-2xl'} ${assistantInWindow ? '' : 'invisible'}`}
            >
              {keepAssistantMounted ? (
                <div
                  ref={attachWindowSlot}
                  inert={!assistantInWindow}
                  className={floatingFace ? 'pbl-floating-conversation' : 'h-full min-h-0'}
                />
              ) : (
                assistant
              )}
              {floatingFace && assistantInWindow && (
                <div className="pbl-floating-face">{floatingFace}</div>
              )}
            </FloatingWindow>
          </div>
        )}
      </div>
      {keepAssistantMounted && host && createPortal(assistant, host)}
    </div>
  );
}
