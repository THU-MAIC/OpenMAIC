'use client';
import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { Whiteboard } from '@openmaic/dsl';
import { WhiteboardWindow } from '@/components/whiteboard/whiteboard-window';
import { explainBoardAtSeq } from '@/lib/pbl/v3/board-presentation';
import { wbClearMs } from '@/lib/choreography/timing';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useCanvasStore } from '@/lib/store/canvas';
import type { LearningView } from '@/lib/pbl/v3/types';

type BoardProps = {
  board: NonNullable<LearningView['explainBoard']>;
  /** Elements the role has written but not yet reached in what it is saying. */
  hidden?: ReadonlySet<string>;
  /** Wipes already made that the role's telling has not reached: the board is still as it was. */
  clears?: number;
  /** Elements already taken off the board that the telling has not reached: still on it. */
  kept?: ReadonlySet<string>;
  onClose: () => void;
};

type BoardElements = ReadonlyMap<string, Whiteboard['elements'][number]>;
type Board = BoardProps['board'];

type PlaybackProps = BoardProps & {
  open: boolean;
  playing: boolean;
  /** The active telling's last released write; no cursor displays the settled board. */
  boardCursor?: { turn: string; seq?: number | null };
};

export function ExplainBoard(props: PlaybackProps) {
  return props.board.timeline ? (
    <PresentedBoard key={props.board.timeline.sessionId} {...props} />
  ) : (
    <LegacyBoard {...props} />
  );
}

const emptyBoard: Board = { whiteboard: null, lastSeq: null };

/** Observe the projection while minimized too. The host can finish writing a whole
 * explanation while this learner is still reading its first paragraph. */
function PresentedBoard({ board, boardCursor, open, onClose }: PlaybackProps) {
  const [previous, setPrevious] = useState({ source: emptyBoard, frame: emptyBoard });
  const active = boardCursor !== undefined;
  // A retry can start from an earlier turn after the learner has already seen a newer frame.
  const reached = Math.max(previous.frame.lastSeq ?? -1, boardCursor?.seq ?? -1);
  const seq = reached < 0 ? null : reached;
  const available = useMemo(
    // A host that has no board for this learner also invalidates the retained picture.
    () => (active && board.lastSeq !== null ? explainBoardAtSeq(board, seq) : board),
    [active, board, seq],
  );
  // A slow or paused client may have seen a version that has since fallen out of the
  // server's bounded window. Keep the window that supplied its last displayed frame.
  const retained = useMemo(
    () => (available ? undefined : explainBoardAtSeq(previous.source, seq)),
    [available, previous.source, seq],
  );
  const frame = available ?? retained ?? previous.frame;
  const source = available ? board : previous.source;
  if (previous.source !== source || previous.frame !== frame) setPrevious({ source, frame });
  return <ExplainBoardWindow open={open} board={frame} animateClear={active} onClose={onClose} />;
}

/** Older hosts only supply the final board. Retain observed elements through their
 * deletion cue when that intermediate state was available to this client. */
function LegacyBoard({ open, playing, ...props }: PlaybackProps) {
  const live = props.board.whiteboard?.elements ?? [];
  const [known, setKnown] = useState<BoardElements>(() => new Map());
  if (
    live.some((element) => known.get(element.id) !== element) ||
    (!playing && known.size !== live.length)
  ) {
    const next = new Map(playing ? known : undefined);
    for (const element of live) next.set(element.id, element);
    setKnown(next);
  }
  return <ExplainBoardWindow open={open} {...props} known={known} />;
}

type WindowProps = BoardProps & { known?: BoardElements; animateClear?: boolean };

/** A manual page turn belongs to the presented board version, even while minimized. */
function ExplainBoardWindow({ open, ...props }: WindowProps & { open: boolean }) {
  const [pinned, setPinned] = useState<{ seq: number | null; index: number } | null>(null);
  if (!open) return null;
  const seq = props.board.lastSeq;
  const count = props.board.pages?.length ?? 0;
  const index = pinned?.seq === seq ? Math.min(pinned.index, count) : count;
  return (
    <VisibleBoardWindow {...props} index={index} turn={(index) => setPinned({ seq, index })} />
  );
}

function VisibleBoardWindow({
  board,
  hidden,
  clears = 0,
  kept,
  known,
  onClose,
  animateClear = false,
  index,
  turn,
}: WindowProps & { index: number; turn: (index: number) => void }) {
  const { t } = useI18n();
  const pages = board.pages ?? [];
  const page = index < pages.length ? pages[index] : undefined;
  // Until the telling reaches a wipe, the board is the one that was wiped. When it does, that
  // board is swept away as the classroom sweeps its own, and only then is the next one written.
  const before = (count: number) =>
    count > 0 ? (pages.at(-count)?.whiteboard ?? board.whiteboard) : board.whiteboard;
  const lastPage = pages.at(-1);
  const [seen, setSeen] = useState({ clears, archived: lastPage?.id });
  const [swept, setSwept] = useState<Whiteboard | null>(null);
  if (clears !== seen.clears || lastPage?.id !== seen.archived) {
    setSeen({ clears, archived: lastPage?.id });
    if (clears < seen.clears) setSwept(before(seen.clears) ?? null);
    else if (
      animateClear &&
      lastPage &&
      lastPage.id !== seen.archived &&
      board.whiteboard?.elements.length === 0
    )
      setSwept(lastPage.whiteboard);
  }
  useEffect(() => {
    if (!swept) return;
    const canvas = useCanvasStore.getState();
    canvas.setWhiteboardClearing(true);
    const timer = setTimeout(
      () => {
        setSwept(null);
        canvas.setWhiteboardClearing(false);
      },
      Math.min(wbClearMs(swept.elements.length), 900),
    );
    return () => {
      clearTimeout(timer);
      canvas.setWhiteboardClearing(false);
    };
  }, [swept]);
  const shown = board.whiteboard || clears ? (swept ?? before(clears)) : null;
  const restored =
    kept?.size && shown
      ? [...kept].flatMap((id) => {
          const element = known?.get(id);
          return element && !shown.elements.some((now) => now.id === id) ? [element] : [];
        })
      : [];
  const current =
    shown && (hidden?.size || restored.length)
      ? {
          ...shown,
          elements: [...shown.elements, ...restored].filter((element) => !hidden?.has(element.id)),
        }
      : shown;
  const button =
    'grid size-7 place-items-center rounded-full text-gray-500 transition-colors hover:bg-white hover:text-purple-600 hover:shadow-sm disabled:pointer-events-none disabled:opacity-30 dark:text-gray-400 dark:hover:bg-gray-700';
  return (
    <WhiteboardWindow
      testId="pbl-explain-board"
      className="pbl-explain-board z-[30]"
      // A 16:9 sheet under a 56px title bar, clear of the companion at the end edge.
      initial={({ width, height }) => {
        const w = Math.min(Math.max(width - 480, 520), 1000, width - 32);
        const h = Math.min(w * 0.5625 + 56, height - 32);
        return { x: 16, y: 16, width: w, height: h };
      }}
      title={t('whiteboard.title')}
      whiteboard={page ? page.whiteboard : current}
      onClose={onClose}
      actions={
        pages.length > 0 ? (
          // A fixed-width pager: the arrows never move, whatever page is showing.
          <div
            className="flex h-8 items-center rounded-full bg-gray-100/70 px-0.5 dark:bg-gray-800/60"
            data-testid="pbl-board-pager"
            title={
              page
                ? `M${page.milestoneIndex + 1} · ${t(`pblV3.journey.steps.${page.step}`)}`
                : t('pblV3.board.current')
            }
          >
            <button
              type="button"
              className={button}
              aria-label={t('pblV3.board.previous')}
              disabled={index === 0}
              onClick={() => turn(index - 1)}
            >
              <ChevronLeft className="size-4" />
            </button>
            <span className="flex h-full w-12 items-center justify-center text-xs font-medium leading-none tabular-nums text-gray-600 dark:text-gray-300">
              {index + 1}
              <span className="mx-0.5 text-gray-300 dark:text-gray-600">/</span>
              {pages.length + 1}
            </span>
            <button
              type="button"
              className={button}
              aria-label={t('pblV3.board.next')}
              disabled={!page}
              onClick={() => turn(index + 1)}
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        ) : undefined
      }
    />
  );
}
