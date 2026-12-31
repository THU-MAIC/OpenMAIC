'use client';

import { useMobileLayout } from '@/lib/adaptive/adaptive-provider';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import { useStageStore, useCanvasStore } from '@/lib/store';
import { settlePendingStageSave } from '@/lib/store/stage';
import {
  isCurrentSceneEditable,
  isHostedSceneEditable,
  resolveStageChromeMode,
} from '@/lib/edit/stage-mode';
import { isMaicEditorEnabled, isWorkbenchEnabled } from '@/lib/config/feature-flags';
import { EditChromeRoot } from '@/components/edit/EditChromeRoot';
import {
  PlaybackChromeRoot,
  type PlaybackChromeRootHandle,
} from '@/components/edit/PlaybackChromeRoot';
import {
  InteractiveIframeHost,
  type PlaybackInteractiveComponentPick,
  type PlaybackInteractivePickerState,
} from '@/components/scene-renderers/InteractiveIframeHost';
import { CHROME_EASE } from '@/lib/edit/transitions';
import { enterEditMode } from '@/lib/edit/enter-edit-mode';
import { isEditorPreloaded, preloadEditor } from '@/lib/edit/preload-editor';
import { useWorkbenchStore } from '@/lib/workbench/session-store';
import { useWorkbenchPanelState } from '@/lib/workbench/panel-context';
import { useAgentBuildingCourse } from '@/lib/workbench/use-agent-building-course';
import { isCourseWriteLocked } from '@/lib/workbench/course-read-only';
import { workspaceHref } from '@/lib/workbench/workspace-panes';
import {
  AgentFixContext,
  stageAgentFixForWorkspace,
  type AgentFixAccess,
  type AgentFixRequest,
} from '@/lib/workbench/agent-fix-handoff';

/**
 * Stage — top-level classroom container. Standalone classrooms dispatch
 * between the two chrome roots based on `useStageStore.mode`:
 *
 *   mode === 'edit'                → EditChromeRoot
 *   mode === 'playback' / 'autonomous' → PlaybackChromeRoot
 *
 * A hosted classroom takes its learning/editing intent from the pane. The
 * pane applies the course preference and access gates, and this component
 * additionally enforces the live generation fence. This remains view state;
 * the published/persisted StageMode contract does not change.
 *
 * The host itself owns the three-pane layout, the conversation, the session
 * stream and the course sync. Stage's only responsibilities are: mode
 * dispatch and Pro Switch toggle wiring (calls into
 * PlaybackChromeRoot.teardown via ref before flipping mode).
 */
export function Stage({
  classroomId,
  onRetryOutline,
  generationFailureMessage,
  generationFailureDetail,
}: {
  classroomId?: string;
  onRetryOutline?: (outlineId: string) => Promise<void>;
  generationFailureMessage?: string;
  /** The failure behind it, for its technical details. */
  generationFailureDetail?: { errorCode?: string; message?: string };
}) {
  const { mode, setMode, scenes, currentSceneId, generatingOutlines, stage } = useStageStore();
  const navigate = useNavigate();
  const mobile = useMobileLayout();
  const enteringWorkbench = useRef(false);
  const proWorkbenchFlag = isWorkbenchEnabled();
  const editorEnabled = isMaicEditorEnabled();
  const [proRuntime, setProRuntime] = useState<'pending' | 'on' | 'off'>(
    proWorkbenchFlag ? 'pending' : 'off',
  );
  const [serverPersistence, setServerPersistence] = useState(false);
  const currentScene = useStageStore((s) => s.getCurrentScene());
  // The reference implementation makes editing owner-only. `isOwner` is true for the stage creator,
  // so this gate hides Pro mode from visitors / bookmarked viewers — their saves
  // would not pass the owner check anyway.
  const isOwner = useStageStore((s) => s.isOwner);
  const readOnly = useStageStore((s) => s.readOnly);
  // A course its generation run is still producing is read-only until the run
  // completes (the server refuses its edits): the Pro switch shows, disabled,
  // as it does while the browser generates.
  const courseGenerating = useStageStore((s) => s.courseGenerating);
  const agentBuilding = useAgentBuildingCourse(classroomId ?? stage?.id);
  const writeLocked = isCourseWriteLocked({ courseGenerating, agentBuilding });
  const canEditOwnedStage = !mobile && isOwner && !readOnly;

  // Hosted by the Pro workspace's classroom pane. Ambient rather than a prop
  // because `Stage` is built by `ClassroomSurface`, which is mounted by both
  // the route and the pane and has no business knowing which.
  //
  // The provider is the host boundary. Session state intentionally does not
  // participate: it outlives route transitions and previously made an ordinary
  // classroom inherit the workspace's edit chrome after SPA navigation.
  const workbenchPanel = useWorkbenchPanelState();
  const inWorkspacePane = workbenchPanel.hosted;
  const hosted = proWorkbenchFlag && inWorkspacePane;
  useEffect(() => {
    if (!proWorkbenchFlag && (hosted || isOwner)) return;
    let cancelled = false;
    fetch('/api/agent/runtime')
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (cancelled) return;
        if (proWorkbenchFlag) setProRuntime(body?.enabled === true ? 'on' : 'off');
        setServerPersistence(body?.persistence === true);
      })
      .catch(() => {
        if (cancelled) return;
        if (proWorkbenchFlag) setProRuntime('off');
        setServerPersistence(false);
      });
    return () => {
      cancelled = true;
    };
  }, [proWorkbenchFlag, hosted, isOwner]);
  const proWorkbenchEntry = proWorkbenchFlag && proRuntime === 'on';
  // Pane view state comes from the pane boundary, not from the attached-chat
  // fold. `attach()` intentionally rebuilds that fold when Chat changes; using
  // its panelOpen bit here made the keyed edit/playback roots swap for one
  // frame and produced a full classroom flash. The pane's size (split or full
  // screen) does not reach the classroom at all: the pane draws the header,
  // with its own way back, at both sizes.
  const workbenchShowingClassroom = hosted && workbenchPanel.editPinned;

  // Predicate for "can the user enter Pro mode for the current scene?".
  // Single source of truth feeds the Header's Pro Switch state and the
  // auto-exit effect below; keeping them in lock-step prevents an
  // edit-mode entry that would immediately auto-exit.
  const isEditable =
    canEditOwnedStage &&
    !writeLocked &&
    isCurrentSceneEditable({
      currentSceneId,
      sceneCount: scenes.length,
      generatingOutlineCount: generatingOutlines.length,
      hasCurrentScene: !!currentScene,
    });

  // Hosted agent edits are page-scoped for later outlines; a generation run
  // or a live Workbench agent write still locks the whole course.
  const currentStageMatchesHost = !classroomId || stage?.id === classroomId;
  const hostedSceneEditable = isHostedSceneEditable({
    editorEnabled,
    isOwner: canEditOwnedStage && !writeLocked,
    stageMatchesHost: currentStageMatchesHost,
    currentSceneId,
    sceneCount: scenes.length,
    generatingOutlineCount: generatingOutlines.length,
    hasCurrentScene: !!currentScene,
  });
  const chromeEditable = hosted ? hostedSceneEditable : isEditable;
  // Only an already mounted learning surface stays up during edit entry.
  // Cold editing mounts and reopened editors wait in the neutral loading shell.
  const [editorPreloadState, setEditorPreloadState] = useState<
    'idle' | 'loading' | 'playback' | 'ready' | 'failed'
  >(() => (isEditorPreloaded() ? 'ready' : 'idle'));
  const playbackRef = useRef<PlaybackChromeRootHandle>(null);
  // Teardown quiesces the learning surface (engine, SSE, audio) for good. When
  // an edit entry that already tore it down is abandoned — the user picks
  // Learn again first, or the editor fails to load — the same root would stay
  // on screen, stopped. Bumping this key mounts a fresh one instead, so the
  // learning surface always matches the selected mode.
  const [playbackEpoch, setPlaybackEpoch] = useState(0);
  const remountPlayback = useCallback(() => setPlaybackEpoch((epoch) => epoch + 1), []);
  // What the latest run of the entry effect is for: a deferred remount only
  // applies if the same course is still on learning by the time it lands.
  const entryRef = useRef<{ classroomId: string | undefined; editing: boolean }>({
    classroomId: undefined,
    editing: false,
  });

  useEffect(() => {
    const mountedPlayback = playbackRef.current;
    const editing = Boolean(hosted && workbenchShowingClassroom && hostedSceneEditable);
    entryRef.current = { classroomId, editing };
    if (!editing) {
      setEditorPreloadState(
        hosted && workbenchPanel.visible && currentStageMatchesHost && mountedPlayback
          ? 'playback'
          : 'idle',
      );
      return;
    }
    if (!mountedPlayback && isEditorPreloaded()) {
      setEditorPreloadState('ready');
      return;
    }
    let cancelled = false;
    let tornDown = false;
    let activated = false;
    // The old root's teardown (engine, SSE, audio — including the global speech
    // cancel) must finish before a fresh root mounts, or its cleanup would run
    // against the new playback.
    let teardownSettled: Promise<unknown> = Promise.resolve();
    // Then only for this course, and only while learning is what it shows: this
    // entry failed and is still current, or the latest run is on learning.
    const remountAfterTeardown = () => {
      tornDown = false;
      void teardownSettled.then(() => {
        const latest = entryRef.current;
        if (latest.classroomId !== classroomId) return;
        if (!cancelled || !latest.editing) remountPlayback();
      });
    };
    setEditorPreloadState((previous) =>
      mountedPlayback && previous === 'playback' ? 'playback' : 'loading',
    );
    void enterEditMode({
      teardown: () => {
        if (!mountedPlayback) return undefined;
        tornDown = true;
        const done = mountedPlayback.teardown();
        teardownSettled = Promise.resolve(done).catch(() => undefined);
        return done;
      },
      preload: preloadEditor,
      activate: () => {
        if (cancelled) return;
        activated = true;
        setEditorPreloadState('ready');
      },
      onError: (error) => {
        console.error('[Stage] hosted editor entry failed', error);
        if (cancelled) return;
        // Still on learning, but its root was already torn down: one fresh
        // root, and the cleanup below must not mount another.
        if (tornDown) remountAfterTeardown();
        setEditorPreloadState((previous) => (previous === 'playback' ? 'playback' : 'failed'));
      },
    });
    return () => {
      cancelled = true;
      // Abandoned before the editor took over: the learning root stays.
      if (tornDown && !activated) remountAfterTeardown();
    };
  }, [
    remountPlayback,
    hosted,
    workbenchShowingClassroom,
    hostedSceneEditable,
    classroomId,
    workbenchPanel.visible,
    currentStageMatchesHost,
  ]);

  // Resolve before paint so a restored edit preference cannot override a
  // generating course's fence or leak into a different course's chrome.
  const chromeMode = resolveStageChromeMode({
    storedMode: mobile && mode === 'edit' ? 'playback' : mode,
    hosted,
    workbenchShowingClassroom,
    workbenchLearning:
      hosted &&
      workbenchPanel.visible &&
      (workbenchPanel.learning ||
        writeLocked ||
        (workbenchShowingClassroom && editorPreloadState === 'playback')),
    isEditable: chromeEditable,
    hasCurrentScene: !!currentScene,
    stageMatchesHost: currentStageMatchesHost,
    editorReady: editorPreloadState === 'ready',
    editorLoadFailed: editorPreloadState === 'failed',
  });

  useEffect(() => {
    if (!hosted || chromeMode !== 'edit') return;
    return () => useCanvasStore.getState().resetCanvasState();
  }, [hosted, chromeMode]);

  const [playbackInteractivePicker, setPlaybackInteractivePicker] =
    useState<PlaybackInteractivePickerState | null>(null);
  const handlePlaybackInteractivePick = useCallback((pick: PlaybackInteractiveComponentPick) => {
    playbackRef.current?.acceptInteractivePick(pick);
  }, []);
  const handleInteractiveMediaPlay = useCallback(() => {
    playbackRef.current?.pauseForInteractiveMedia();
  }, []);
  const handlePlaybackInteractiveCancel = useCallback(() => {
    playbackRef.current?.cancelElementPick();
  }, []);

  // Pro Switch handler. Edit→playback is a plain flip (PlaybackChromeRoot
  // will mount fresh; its engine effect re-inits). Playback→edit must
  // await SSE / engine / TTS teardown so PlaybackChromeRoot is quiescent
  // before it unmounts.
  const handleToggleEditMode = useCallback(async () => {
    if (mode === 'edit') {
      // Done editing: the edits reach the server before the editor goes away.
      await settlePendingStageSave();
      // The wait can take a moment; act on the mode as it is now, not as it
      // was when the switch was flipped.
      if (useStageStore.getState().mode === 'edit') setMode('playback');
      return;
    }
    // Load the editor chunk (slide + quiz surfaces) BEFORE flipping mode,
    // so the edit chrome animates in with its content already present and
    // the slide surface registered — no mid-animation pop-in / NOOP flash.
    // Runs concurrently with teardown; the import is promise-cached so it's
    // a no-op on subsequent toggles.
    await enterEditMode({
      teardown: () => playbackRef.current?.teardown(),
      preload: preloadEditor,
      activate: () => setMode('edit'),
      // Stay in playback so the failure surfaces rather than half-entering
      // edit mode — on a fresh root, since the old one was torn down.
      onError: (error) => {
        console.error('[Stage] Pro mode entry failed during teardown', error);
        remountPlayback();
      },
    });
  }, [mode, setMode, remountPlayback]);

  // Auto-exit edit mode when the current scene becomes uneditable
  // (pending generation, no scenes, currently generating).
  useEffect(() => {
    if (mode === 'edit' && !isEditable) {
      setMode('playback');
    }
  }, [mode, isEditable, setMode]);

  // Non-owners and transport-fenced owners get no Pro toggle at all: without a
  // handler the Header/CommandBar omit the whole switch. Editable owners keep
  // it while a scene is still generating (rendered disabled), matching upstream.
  const toggleHandler = editorEnabled && canEditOwnedStage ? handleToggleEditMode : undefined;
  const setPanelOpen = useWorkbenchStore((s) => s.setPanelOpen);

  /**
   * In the reference implementation, Pro Mode on a regular classroom is the workspace, not the old
   * right-rail editor. The conversation on the left is where further instructions
   * go; the classroom stays on the right.
   *
   * It opens the course and NOTHING else. Minting a conversation here created one
   * empty session per Pro-mode entry — leave and come back three times, three rows
   * in the rail — and named each one after the classroom, which said the two were
   * one object. The workspace decides what the middle column holds (the user's most
   * recent conversation, or an empty composer whose first message creates one), so
   * this is now a plain navigation with no request behind it.
   */
  const handleEnterWorkbench = useCallback(() => {
    if (!stage?.id || enteringWorkbench.current) return;
    enteringWorkbench.current = true;
    try {
      setPanelOpen(true, true);
      navigate(workspaceHref({ sessionId: null, courseId: stage.id }), { replace: true });
    } finally {
      enteringWorkbench.current = false;
    }
  }, [navigate, setPanelOpen, stage?.id]);

  // A classroom hosted by the workspace has no edit control of its own: the
  // pane's Learn | Edit switch lives in its header, at both sizes. On the
  // classroom route the control flips this page's own editor; where the
  // workbench is part of the build it takes the workspace's Learn | Edit form,
  // and, once the workspace is known to be reachable, the collapse glyph that
  // opens this course in it.
  const chromeToggleHandler = hosted ? undefined : toggleHandler;
  const workbenchControls = !hosted && proWorkbenchFlag;
  // The workspace is for the course's owner. A visitor (a shared link, a
  // public course) gets the same classroom chrome with no owner controls —
  // no Learn | Edit (no toggle handler) and no way into this course in the
  // workspace — and, instead, the way into their own workbench: make a course
  // of their own (the home page is the workbench, where a newcomer gets the
  // tour and the guide course).
  const openInWorkspace =
    !hosted && proWorkbenchEntry && isOwner ? handleEnterWorkbench : undefined;
  const makeOwnCourseHref = !hosted && proWorkbenchEntry && !isOwner ? '/' : undefined;
  const hasPblScene = scenes.some((scene) => scene.content?.type === 'pbl');
  const canCopyCourse = !hosted && !isOwner && !hasPblScene && serverPersistence;

  // "Fix with agent" (issue #2329): where a course's problems can be handed to
  // a conversation. Hosted, the pane already resolved it from the workspace's
  // access answer (this store's `isOwner` is standalone-only knowledge).
  // Standalone, the classroom stages the request and goes to the workspace
  // exactly as "open in workspace" does — offered only where that conversation
  // could change the course: its owner, with the Pro runtime on and no
  // generation run holding the course.
  const handOffToWorkspace = useCallback(
    async (request: AgentFixRequest) => {
      // Flush any pending save before opening the conversation so the agent
      // reads the same document state the owner sees in the issues list.
      await settlePendingStageSave();
      stageAgentFixForWorkspace(request);
      handleEnterWorkbench();
    },
    [handleEnterWorkbench],
  );
  const agentFix = useMemo<AgentFixAccess>(
    () => ({
      handOff: hosted
        ? workbenchPanel.requestAgentFix
        : proWorkbenchEntry && canEditOwnedStage && !courseGenerating
          ? handOffToWorkspace
          : null,
    }),
    [
      hosted,
      workbenchPanel.requestAgentFix,
      proWorkbenchEntry,
      canEditOwnedStage,
      courseGenerating,
      handOffToWorkspace,
    ],
  );

  // Mode swap choreography — a clean opacity cross-fade. Both roots layer
  // via `absolute inset-0` so they coexist for the ~280ms window without
  // one popping out before the other arrives. The outgoing root keeps
  // rendering its canvas during exit so `canvasStore` (the shared scale
  // writer) doesn't briefly read zero.
  //
  // Deliberately NO transform (translateY) on these layers: the edit
  // chrome hosts the Pro Switch / settings pill, which morph across the
  // swap via `layoutId`. A transform on this ancestor distorts motion's
  // layout measurement (the pill visibly drifts) and the blurred chrome
  // would repaint its backdrop-filter every frame while translating. A
  // pure fade keeps layout static so the shared elements land precisely.
  //
  // The classroom itself is built once and mounted either full-bleed (the
  // route) or inside the workspace's classroom pane: there is exactly one of
  // these expressions in the app, so "the pane IS the classroom" is
  // structural rather than aspirational.
  const classroomChrome = (
    <AnimatePresence initial={false}>
      {/* The dispatch is exhaustive on `chromeMode` on purpose. The learning
          chrome is reached ONLY by an explicit playback resolution, so it can
          no longer be inherited as the else-branch of a condition about
          something else — a resolved `edit` with no scene to hand shows the
          neutral shell and waits, exactly as `loading` does. */}
      {chromeMode === 'edit' && currentScene ? (
        <motion.div
          key="edit"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.28, ease: CHROME_EASE }}
          className="absolute inset-0 flex"
        >
          <EditChromeRoot
            scene={currentScene}
            isEditable={chromeEditable}
            onToggleEditMode={chromeToggleHandler}
            workbenchControls={workbenchControls}
            onOpenInWorkspace={openInWorkspace}
          />
        </motion.div>
      ) : chromeMode === 'playback' || chromeMode === 'autonomous' ? (
        <motion.div
          key="playback"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.28, ease: CHROME_EASE }}
          className="absolute inset-0 flex"
        >
          <PlaybackChromeRoot
            key={playbackEpoch}
            ref={playbackRef}
            onInteractivePickerChange={setPlaybackInteractivePicker}
            onRetryOutline={onRetryOutline}
            generationFailureMessage={generationFailureMessage}
            generationFailureDetail={generationFailureDetail}
            canEnterProMode={isEditable}
            onEnterProMode={chromeToggleHandler}
            workbenchControls={workbenchControls}
            onOpenInWorkspace={openInWorkspace}
            makeOwnCourseHref={makeOwnCourseHref}
            canCopyCourse={canCopyCourse}
            hideHeader={hosted}
          />
        </motion.div>
      ) : (
        <div
          key="loading"
          data-testid="stage-editor-loading"
          className="absolute inset-0 flex bg-background"
          aria-busy="true"
        />
      )}
    </AnimatePresence>
  );

  const [classroomHost, setClassroomHost] = useState<HTMLDivElement | null>(null);
  return (
    <AgentFixContext.Provider value={agentFix}>
      <div
        ref={setClassroomHost}
        data-classroom-stage
        data-mobile={
          mobile && (!workbenchPanel.hosted || workbenchPanel.visible) && chromeMode !== 'edit'
        }
        className="relative flex flex-1 overflow-hidden"
      >
        {/* The edit-mode guard has been removed (#1961 decision change 2026-08-23): a
            new agent version directly replaces the canvas, except a scene with an
            edit not yet saved, which the freshness sync leaves alone until it is
            (see useStageFreshnessSync). There is no longer an "agent modified this
            page" banner or a manual reload entry. */}
        {classroomChrome}
        {/* Keep-alive host for interactive scene iframes (#619). Lives here, above
            the mode-swap subtree, so its iframes survive Pro mode toggles and
            scene switches instead of reloading on every remount. */}
        <InteractiveIframeHost
          portalContainer={classroomHost}
          onMediaPlay={handleInteractiveMediaPlay}
          playbackPicker={playbackInteractivePicker}
          onPlaybackPick={handlePlaybackInteractivePick}
          onPlaybackCancel={handlePlaybackInteractiveCancel}
        />
      </div>
    </AgentFixContext.Provider>
  );
}
