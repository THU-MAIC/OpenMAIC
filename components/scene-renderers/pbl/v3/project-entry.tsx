'use client';
import { studyClient } from '@/lib/pbl/study-client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LoaderCircle, Maximize2, Minimize2 } from 'lucide-react';
import { toast } from 'sonner';
import type { PblProject } from '@/runtime/contract/generated/sdk';
import { useStageStore } from '@/lib/store/stage';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useWorkbenchShellExtensions } from '@/lib/workbench/shell-extensions';
import { ProjectHero } from '../project-hero';
import { ProjectCast } from './project-cast';
import { PBLWorkspaceLayer } from '../workspace-layer';
import { ProjectReport } from './project-report';
import { PBLV3Workspace } from './workspace';

interface ProjectEntryProps {
  sceneId: string;
  projectChecksum?: string;
}

export function PBLV3Container(props: ProjectEntryProps) {
  const { identity } = useWorkbenchShellExtensions();
  const signIn = identity?.signIn;
  // In-place sign-in or sign-out invalidates the overview and any open report or workspace.
  return (
    <ProjectEntry
      key={identity?.signedIn ? 'account' : 'guest'}
      {...props}
      onSignIn={signIn?.onProjectStart ?? signIn?.onSelect}
    />
  );
}

function ProjectEntry({
  sceneId,
  projectChecksum,
  onSignIn,
}: ProjectEntryProps & { onSignIn?: () => void }) {
  const stageId = useStageStore((state) => state.stage?.id);
  const { t } = useI18n();
  const hostRef = useRef<HTMLDivElement>(null);
  const [entrance, setEntrance] = useState<PblProject | null>(null);
  const [error, setError] = useState('');
  const [reportOpen, setReportOpen] = useState(false);
  const [entered, setEntered] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [autoExpand, setAutoExpand] = useState(false);
  const [initialEntry, setInitialEntry] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [fullscreenRoot, setFullscreenRoot] = useState<Element | null>(null);
  const [portalHost] = useState(() => {
    if (typeof document === 'undefined') return null;
    const host = document.createElement('div');
    host.dataset.pblV3Portal = '';
    return host;
  });
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!stageId) return;
    const controller = new AbortController();
    void studyClient
      .getPblProject({ courseId: stageId, sceneId }, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setError('');
        setEntrance(data);
        setReportOpen(false);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setError(reason.message);
        setEntrance(null);
        setReportOpen(false);
        setEntered(false);
        setExpanded(false);
        setAutoExpand(false);
      });
    return () => controller.abort();
  }, [stageId, sceneId, projectChecksum, reload]);
  useEffect(() => {
    const sync = () => setFullscreenRoot(document.fullscreenElement);
    sync();
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  useLayoutEffect(() => {
    if (!portalHost) return;
    // Keep the host in the playback stage even when it is not fullscreen.
    // Reparenting a connected iframe with appendChild reloads its document,
    // even though React preserves the workspace instance and portal target.
    const target =
      fullscreenRoot ?? hostRef.current?.closest('[data-playback-stage]') ?? document.body;
    if (portalHost.parentElement === target) return;
    const move = (target as Element & { moveBefore?: (node: Node, before: Node | null) => void })
      .moveBefore;
    if (portalHost.isConnected && move) move.call(target, portalHost, null);
    else target.appendChild(portalHost);
  }, [fullscreenRoot, portalHost]);
  // Only unmount detaches the host; fullscreen changes must never run this cleanup.
  useLayoutEffect(() => () => portalHost?.remove(), [portalHost]);
  const launch = () => {
    if (entrance?.signInRequired) {
      if (onSignIn) onSignIn();
      else toast.info(t('workspace.account.signIn'));
      return;
    }
    setInitialEntry(entrance?.started === false);
    setAutoExpand(true);
    setReportOpen(false);
    setEntered(true);
  };
  const returnToHero = useCallback(() => {
    setReportOpen(false);
    setEntered(false);
    setExpanded(false);
    setAutoExpand(false);
    setReload((value) => value + 1);
  }, []);
  return (
    <div ref={hostRef} className="h-full w-full" data-testid="pbl-v3-entry">
      {!entered &&
        (entrance?.companions ? (
          <ProjectCast
            details={entrance.hero}
            journey={entrance.journey === 'four-stage' ? 'four-stage' : undefined}
            started={entrance.started}
            completed={!!entrance.reportAvailable}
            onReport={
              entrance.reportAvailable && entrance.studyId
                ? () => {
                    setAutoExpand(true);
                    setReportOpen(true);
                  }
                : undefined
            }
            onStart={launch}
            onContinue={launch}
          />
        ) : entrance ? (
          <ProjectHero
            details={entrance.hero}
            started={entrance.started}
            completed={!!entrance.reportAvailable}
            onReport={
              entrance.reportAvailable && entrance.studyId
                ? () => {
                    setAutoExpand(true);
                    setReportOpen(true);
                  }
                : undefined
            }
            onStart={launch}
            onContinue={launch}
          />
        ) : error ? (
          <div role="alert" className="flex h-full flex-col items-center justify-center gap-3">
            <p>{error}</p>
            <button
              onClick={() => {
                setError('');
                setReload((value) => value + 1);
              }}
            >
              {t('pblV3.retry')}
            </button>
          </div>
        ) : (
          <div
            role="status"
            className="flex h-full items-center justify-center gap-2 text-muted-foreground"
          >
            <LoaderCircle size={16} className="animate-spin" />
            {t('pblV3.loading')}
          </div>
        ))}
      {(entered || reportOpen) &&
        portalHost &&
        createPortal(
          <PBLWorkspaceLayer
            hostRef={hostRef}
            expanded={expanded}
            autoExpand={autoExpand}
            nativeFullscreen={!!fullscreenRoot}
            onExpandedChange={setExpanded}
            onAutoExpandConsumed={() => setAutoExpand(false)}
            showExpandControl
            modalOpen={onboardingOpen}
            hideControls={!reportOpen}
          >
            {reportOpen && entrance?.studyId ? (
              <div className="pbl-workbench relative h-full">
                <ProjectReport
                  studyId={entrance.studyId}
                  title={entrance.hero.title}
                  open
                  onClose={returnToHero}
                  onWorkbench={launch}
                />
              </div>
            ) : (
              <PBLV3Workspace
                // Keep the layout, but reopen against the server's resolved package. An
                // imported course may still be pinned to the same study after a scene edit.
                key={entrance?.projectChecksum}
                previewChecksum={entrance?.previewChecksum ?? entrance?.projectChecksum}
                sceneId={sceneId}
                projectHero={entrance?.hero}
                companions={entrance?.companions}
                onReturnToHero={returnToHero}
                // Eligibility belongs to this Hero entry, not the current layout.
                // layoutReady still waits for the initial expansion to settle.
                tourHost={portalHost}
                autoOnboarding={entered}
                initialEntry={initialEntry}
                layoutReady={!autoExpand}
                onOnboardingChange={setOnboardingOpen}
                toolbarControl={
                  <button
                    type="button"
                    data-testid="pbl-workspace-size"
                    className="rounded border p-1.5 hover:bg-muted"
                    aria-label={t(
                      fullscreenRoot
                        ? 'pbl.v2.workspace.exitNativeFullscreen'
                        : expanded
                          ? 'pbl.v2.workspace.exitFullscreen'
                          : 'pbl.v2.workspace.enterFullscreen',
                    )}
                    onClick={() => {
                      if (fullscreenRoot) document.exitFullscreen?.().catch(() => {});
                      else setExpanded(!expanded);
                    }}
                  >
                    {expanded || fullscreenRoot ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                  </button>
                }
              />
            )}
          </PBLWorkspaceLayer>,
          portalHost,
        )}
    </div>
  );
}
