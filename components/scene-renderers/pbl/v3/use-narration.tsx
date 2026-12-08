'use client';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AudioIndicatorState } from '@/components/roundtable/audio-indicator';
import { useModelCapabilities } from '@/lib/model-settings/use-model-settings';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useDiscussionTTS } from '@/lib/hooks/use-discussion-tts';
import {
  acknowledgeSilentCompletion,
  boardAt,
  boardWrites,
  continuationSteps,
  narrationSegments,
  narrationSteps,
  narrationTurn,
  pointerAt,
  recoveredReviewSpeech,
  replyDisplayCursor,
  revealedMarkdown,
  settledBoardCue,
  spokenText,
  synthesisText,
  unspokenReceipt,
  type NarrationProgress,
  type NarrationTarget,
  type NarrationStep,
} from '@/lib/pbl/v3/narration';
import { renderedNarrationText } from '@/lib/pbl/v3/narration-speech';
import type { LearningView } from '@/lib/pbl/v3/types';
import { pblNarrators } from '@/lib/pbl/v3/personas';
import type { LearningConversationEntry } from '@/lib/pbl/v3/conversation';
import { StreamBuffer } from '@/lib/buffer/stream-buffer';
import { WB_DRAW_MS } from '@/lib/choreography/timing';
import { useSettingsStore } from '@/lib/store/settings';

/** Silent reading time for one piece of speech when no voice is available. */
const readingTime = (text: string) => Math.max(1500, Array.from(text).length * 220);
/** A wiped board takes this long to sweep away before anything new is written on it. */
const SWEEP = 1000;
/** The classroom's own pacing for a live turn: a breath after speech, a beat after each action. */
const PACING = { postTextDelayMs: 1200, actionDelayMs: WB_DRAW_MS };
const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

/**
 * Tells the role's reply through the classroom's own pacing layer. The stream fills a
 * StreamBuffer as fast as it comes; the buffer's one playhead walks it as the classroom
 * does: text is revealed character by character and read aloud, the playhead holds until
 * the voice has finished it, and only then are the calls that follow made, one at a time.
 * The bubble, the tool line under it, the whiteboard and the pointer all follow that one
 * playhead. History rests on its last word. A reply seen live, or one attributed by the
 * host to a retry accepted in this mounted lesson, can start playback.
 */
export function useNarration(
  conversation: LearningConversationEntry[],
  stageKey: string,
  {
    onPoint,
    onBoard,
    onTold,
    roleVoices,
    files,
    journey,
    resumableNarration = false,
    nextInstruction,
    nextActionLabel,
    completionConfirmation,
  }: {
    roleVoices?: LearningView['roleVoices'];
    files?: LearningView['files'];
    journey?: LearningView['state']['journey'];
    resumableNarration?: boolean;
    nextInstruction?: string;
    nextActionLabel?: string;
    completionConfirmation?: string;
    /** The role points at code or at the running application, or stops pointing. */
    onPoint?: (point: NarrationTarget | null) => void;
    /** The role brings the whiteboard into view, or puts it away. */
    onBoard?: (show: boolean) => void;
    /** How far the telling has got, for whatever else shows the same conversation. */
    onTold?: (told: NarrationProgress | null) => void;
  },
) {
  const { t, locale } = useI18n();
  const acknowledgement = t('pblV3.journey.acceptedResponse');
  const ttsMuted = useSettingsStore((state) => state.ttsMuted);
  const [audio, setAudio] = useState<AudioIndicatorState>('idle');
  const { tts: target } = useModelCapabilities();
  const agents = useMemo(
    () => pblNarrators(roleVoices, target, journey),
    [roleVoices, target, journey],
  );
  const tts = useDiscussionTTS({
    resumableNarration,
    enabled: !ttsMuted,
    agents,
    onAudioStateChange: (_agent, state) => setAudio(state),
  });
  const ttsRef = useRef(tts);
  const canContinue = useRef(!!nextInstruction);
  const speechContext = useRef({ files, locale });
  // Where the buffer's playhead is: the step being told, how much of its text is out, and
  // whether the learner has paused the telling.
  const [stage, setStage] = useState<{
    id: string;
    head: string | null;
    text: string;
    paused: boolean;
  } | null>(null);
  const run = useRef<{
    id: string;
    turn: string;
    entry: LearningConversationEntry;
    drained: boolean;
    continuation?: string;
    buffer: StreamBuffer;
    /** A legacy receipt can replace earlier prose, moving following tools to a new index. */
    queued: Map<string, NarrationStep>;
    openText: { id: string; length: number } | null;
    done: boolean;
    /** The buffer numbers its text parts; each one belongs to a particular source step. */
    says: string[];
    voiced: Map<string, string>;
    priorSpeech: string[];
    reading: { id: string; since: number; ms: number } | null;
  } | null>(null);
  // A reply the learner stopped is not taken up again while it is still being produced.
  const [interruption, setInterruption] = useState<{ turn?: string; commandId?: string }>();
  const [retry, setRetry] = useState<{
    commandId: string;
    stageKey: string;
    previous?: string;
    previousCommand?: string;
    input?: string;
    accepted: boolean;
  } | null>(null);
  const last = conversation.findLast((item) => !item.boundary);
  const latestReply = last?.speaker !== 'user' ? last : undefined;
  const input = latestReply && narrationTurn(latestReply);
  const inputTurn = input && `${stageKey}:${input}`;
  // Worker takeovers share a playhead. A separate learner retry owns its own reply.
  const retryCommandId = latestReply?.retryCommandId;
  const turn = retryCommandId && inputTurn ? `${inputTurn}:retry:${retryCommandId}` : inputTurn;
  const stoppedHere =
    (!!inputTurn && inputTurn === interruption?.turn) ||
    (!!latestReply?.retryCommandId && latestReply.retryCommandId === interruption?.commandId);
  const currentInput = last && narrationTurn(last);
  // An empty queued placeholder can precede the worker's first attributed entry.
  // A different real input/command retires this local request even if old history returns.
  const superseded =
    !!retry &&
    (retry.stageKey !== stageKey ||
      (!!last &&
        (last.id !== retry.previous || last.retryCommandId !== retry.previousCommand) &&
        (last.retryCommandId
          ? last.retryCommandId !== retry.commandId
          : currentInput !== retry.input &&
            !(last.status === 'running' && !last.parts.length && last.speaker !== 'user'))));
  useLayoutEffect(() => {
    if (superseded) setRetry(null);
  }, [superseded]);
  const previous = run.current;
  let entry = latestReply;
  // A worker can finish its replacement attempt before the learner has even heard
  // the first one. Drain the local playhead before taking up the next attempt.
  if (previous && previous.turn === turn && previous.id !== latestReply?.id) {
    const index = conversation.findIndex((item) => item.id === previous.id);
    if (!previous.drained) entry = conversation[index] ?? previous.entry;
    else if (index >= 0)
      entry =
        conversation
          .slice(index + 1)
          .find(
            (item) =>
              item.speaker !== 'user' &&
              !item.boundary &&
              narrationTurn(item) === input &&
              item.retryCommandId === retryCommandId,
          ) ?? latestReply;
  }
  const complete = !!entry && (entry.status !== 'running' || entry.id !== latestReply?.id);
  const failed = latestReply?.status === 'failed' || latestReply?.status === 'cancelled';
  const resumedAttempt =
    !!retry?.accepted &&
    !superseded &&
    !!entry &&
    entry === latestReply &&
    (entry.id !== retry.previous ||
      (entry.continuationStart !== undefined && entry.retryCommandId !== retry.previousCommand)) &&
    (entry.status === 'running' || entry.status === 'succeeded') &&
    (entry.retryCommandId === retry.commandId ||
      // Older servers did not attribute replies. Only release their currently running replacement.
      (stoppedHere &&
        !entry.retryCommandId &&
        currentInput === retry.input &&
        entry.status === 'running'));
  const live =
    turn &&
    (!stoppedHere || resumedAttempt) &&
    !failed &&
    ((resumedAttempt && (previous?.id !== entry?.id || previous?.turn !== turn)) ||
      entry?.status === 'running' ||
      (entry && previous?.turn === turn && previous.id !== entry.id))
      ? entry?.id
      : undefined;
  const speaker = entry?.speaker;
  const active =
    stage && entry?.id === stage.id && previous?.turn === turn && !failed ? stage : null;
  const telling = !!active || !!live;
  // An invalidated completion is still part of the transcript, but it no longer
  // authorizes a spoken button instruction. Show its neutral receipt only at rest.
  const instruction =
    nextInstruction ?? (!telling && complete ? completionConfirmation : undefined);
  const projected = useMemo(() => {
    if (!entry) return [];
    const steps = narrationSteps(
      entry,
      instruction,
      nextActionLabel && completionConfirmation
        ? { label: nextActionLabel, confirmation: completionConfirmation }
        : undefined,
    );
    return acknowledgeSilentCompletion(steps, acknowledgement);
  }, [entry, instruction, nextActionLabel, completionConfirmation, acknowledgement]);
  // A tool result can arrive before the revision that enables its button. Only a turn
  // already told in this tab may pick up that last cue after its playhead has drained.
  const lateHandoff =
    nextInstruction &&
    previous?.drained &&
    previous.turn === turn &&
    previous.id === entry?.id &&
    !stoppedHere &&
    !failed
      ? projected.find(
          (step) =>
            step.part >= (entry?.continuationStart ?? 0) &&
            step.id.endsWith(':continue') &&
            !previous.voiced.has(step.id),
        )?.id
      : undefined;
  const continuation = lateHandoff || (active ? previous?.continuation : undefined);
  // A legacy receipt can replace the text in the transcript while its audio is playing.
  // Keep already queued steps in playback order; at rest use the canonical transcript.
  const queued = active ? previous?.queued : undefined;
  const steps = useMemo(() => {
    // A late availability change cannot replay board actions, move a pointer or re-hide earlier text.
    if (continuation) return projected.filter((step) => step.id === continuation);
    if (!telling) return projected;
    const priorSpeech =
      previous?.turn === turn && previous
        ? previous.id === entry?.id
          ? previous.priorSpeech
          : [...previous.priorSpeech, ...previous.voiced.values()]
        : [];
    const ordered = new Map(queued);
    for (const step of entry ? continuationSteps(entry, projected, { files, locale }) : projected) {
      if (step.kind === 'say' && step.id.startsWith('question-')) {
        if (ordered.has(step.id)) continue;
        const before = [...ordered.values()].flatMap((item) =>
          item.kind === 'say' && !item.streaming ? [item.markdown ?? item.text] : [],
        );
        const markdown = unspokenReceipt(step.markdown ?? step.text, [...priorSpeech, ...before]);
        const text = spokenText(markdown);
        if (text) ordered.set(step.id, { ...step, text, markdown });
      } else ordered.set(step.id, step);
    }
    return [...ordered.values()];
  }, [projected, queued, telling, previous, turn, entry, continuation, files, locale]);
  const segments = useMemo(() => narrationSegments(steps), [steps]);
  const writes = useMemo(() => boardWrites(steps), [steps]);
  useLayoutEffect(() => {
    ttsRef.current = tts;
    canContinue.current = !!nextInstruction;
    speechContext.current = { files, locale };
  });

  const stop = () => {
    run.current?.buffer.shutdown();
    run.current = null;
    ttsRef.current.cleanup();
    setStage(null);
  };
  const stopRef = useRef(stop);
  useEffect(() => {
    stopRef.current = stop;
  });

  useEffect(() => {
    if (run.current && (run.current.turn !== turn || failed)) stopRef.current();
    if (resumedAttempt) {
      // The stream may have started this very attempt before the acknowledgement arrived.
      setRetry(null);
      if (stoppedHere) setInterruption(undefined);
    }
    if (!turn || !entry || (!lateHandoff && (!live || run.current?.id === live))) return;
    const lastRun = run.current;
    const resumed = lateHandoff ? lastRun : null;
    const priorSpeech =
      resumed?.priorSpeech ??
      (lastRun?.turn === turn ? [...lastRun.priorSpeech, ...lastRun.voiced.values()] : []);
    run.current?.buffer.shutdown();
    ttsRef.current.cleanup();
    const id = entry.id;
    const mine = () => (run.current?.id === id && run.current.turn === turn ? run.current : null);
    // Resolve a silent completion once when its clip starts. Its button can change
    // availability while the buffer is still revealing that same clip.
    let completionClip: { head: string; words: string; prefix: string } | undefined;
    const buffer = new StreamBuffer(
      {
        onAgentStart() {},
        onAgentEnd() {},
        onTextReveal(_message, partId, revealed) {
          const state = mine();
          const head = state?.says[Number(partId.slice(1))];
          const step = head ? state?.queued.get(head) : undefined;
          if (!state || !head || step?.kind !== 'say') return;
          let words: string | undefined;
          if (step.acknowledgement) {
            if (completionClip?.head !== head) {
              const ack = step.acknowledgement;
              const accepted = !state.voiced.has(ack.id);
              const instruction =
                canContinue.current && !state.voiced.has(head) ? ack.instruction : undefined;
              if (accepted) state.voiced.set(ack.id, ack.text);
              if (instruction) state.voiced.set(head, instruction);
              words = [accepted ? ack.text : undefined, instruction].filter(Boolean).join(' ');
              completionClip = {
                head,
                words,
                prefix: !accepted && instruction ? ack.text + ' ' : '',
              };
            }
            if (!completionClip.words) return;
            const length = Math.ceil(
              (revealed.length / step.text.length) * completionClip.words.length,
            );
            revealed = completionClip.prefix + completionClip.words.slice(0, length);
          } else {
            if (head.endsWith(':continue') && !canContinue.current && !state.voiced.has(head))
              return;
            if (!step.streaming && !state.voiced.has(head)) {
              words =
                step.markdown === undefined
                  ? step.text
                  : synthesisText(step.markdown, speechContext.current);
              state.voiced.set(head, step.markdown ?? words);
            }
          }
          if (words !== undefined) {
            if (words) ttsRef.current.handleSegmentSealed(id, step.id, words, speaker ?? null);
            // Muted, or no voice for this role: the playhead holds for reading time instead.
            state.reading =
              !words || ttsRef.current.shouldHold().holding
                ? null
                : {
                    id: step.id,
                    since: Date.now(),
                    ms: readingTime(
                      step.markdown === undefined ? words : renderedNarrationText(step.markdown),
                    ),
                  };
          }
          setStage((now) =>
            now?.id === id && now.head === head && now.text === revealed
              ? now
              : { id, head, text: revealed, paused: now?.paused ?? false },
          );
        },
        async onActionReady(_message, action, signal) {
          // The call is shown being made, and the playhead stays on it until it is done:
          // only then is what it drew on the board, and it is given its beat to be seen.
          const head = action.actionId;
          if (!mine() || signal.aborted) return;
          setStage((now) => ({ id, head, text: '', paused: now?.paused ?? false }));
          for (;;) {
            const state = mine();
            const step = state?.queued.get(head);
            if (signal.aborted || !step || step.kind === 'say') return;
            if (state?.done && step.tool.status === 'running') return;
            if (step.tool.status !== 'running') {
              if (step.kind === 'board' && step.clear) await wait(SWEEP, signal);
              return;
            }
            await wait(100, signal);
          }
        },
        onLiveSpeech() {},
        onSpeechProgress() {},
        onThinking() {},
        onCueUser() {},
        onDone() {
          const state = mine();
          if (state) {
            state.drained = true;
            setStage(null);
          }
        },
        onError() {},
        shouldHoldAfterReveal() {
          const state = mine();
          const hold = ttsRef.current.shouldHold();
          if (hold.holding || !state?.reading) return hold;
          // No voice: hold for as long as the text takes to read.
          return Date.now() - state.reading.since < state.reading.ms
            ? { holding: true, segmentDone: hold.segmentDone }
            : hold;
        },
      },
      PACING,
    );
    run.current = {
      id,
      buffer,
      turn,
      entry,
      drained: false,
      continuation: lateHandoff,
      queued: new Map(),
      openText: null,
      done: false,
      says: [],
      voiced: resumed?.voiced ?? new Map(),
      priorSpeech,
      reading: null,
    };
    buffer.start();
    setStage({ id, head: lateHandoff ?? null, text: '', paused: false });
  }, [live, lateHandoff, turn, failed, entry, speaker, resumedAttempt, stoppedHere]);

  // The stream fills the buffer: new steps are queued, growing text is appended in place.
  useEffect(() => {
    const state = run.current;
    if (!state || state.id !== entry?.id || state.done) return;
    const { buffer } = state;
    state.entry = entry;
    for (const step of steps) {
      const known = state.queued.has(step.id);
      state.queued.set(step.id, step);
      if (known) {
        if (step.kind === 'say' && state.openText?.id === step.id) {
          const delta = step.text.slice(state.openText.length);
          if (delta) {
            buffer.pushText(state.id, delta, speaker);
            state.openText.length = step.text.length;
          }
          if (!step.streaming) {
            buffer.sealText(state.id);
            state.openText = null;
          }
        }
        continue;
      }
      buffer.sealText(state.id);
      state.openText = null;
      if (step.kind === 'say') {
        state.says.push(step.id);
        buffer.pushText(state.id, step.text, speaker);
        if (step.streaming) state.openText = { id: step.id, length: step.text.length };
        else buffer.sealText(state.id);
      } else {
        buffer.pushAction({
          messageId: state.id,
          actionId: step.id,
          actionName: step.tool.name ?? step.tool.action,
          params: {},
          agentId: speaker ?? '',
        });
      }
    }
    if (complete) {
      buffer.pushDone({ totalActions: 0, totalAgents: 1 });
      state.done = true;
    }
  }, [steps, complete, entry, speaker, live, lateHandoff]);
  useLayoutEffect(
    () => () => {
      const previous = run.current;
      run.current = null;
      previous?.buffer.shutdown();
      ttsRef.current.cleanup();
    },
    [stageKey],
  );

  const playing = !!active && !failed;
  const head = playing ? steps.findIndex((step) => step.id === active.head) : -1;
  // At rest the bubble holds the last thing the role said, not the tool calls that closed
  // the reply after it: those have no words, and a bubble without words reads as waiting.
  const at = playing
    ? segments.findIndex((item) => item.from <= head && head <= item.to)
    : Math.max(
        segments.findLastIndex((item) => !!item.say),
        segments.length ? 0 : -1,
      );
  const segment = segments[at];
  const reach = playing ? head : (segment?.to ?? -1);

  const pointed = playing ? pointerAt(steps, reach) : undefined;
  const pointKey = pointed?.id ?? null;
  const point = useRef({ onPoint, target: pointed?.target });
  useEffect(() => {
    point.current = { onPoint, target: pointed?.target };
  });
  useEffect(() => {
    point.current.onPoint?.(pointKey ? (point.current.target ?? null) : null);
  }, [pointKey]);
  useEffect(() => () => point.current.onPoint?.(null), []);

  // The playhead owns this reply. Earlier completed replies also have a resting
  // board: restore it after re-entry or when a new question cuts the telling short.
  const beforeReply = telling && !continuation ? entry?.id : undefined;
  // A local continuation already has a board. Restoring history while its first
  // frame waits for the command receipt would reopen a board the learner closed.
  const keepBoard =
    entry?.continuationStart !== undefined &&
    (telling ||
      (!!retry && retry.commandId === entry.retryCommandId) ||
      (!!previous && previous.turn === turn));
  const settledBoard = useMemo(
    () => (keepBoard ? undefined : settledBoardCue(conversation, beforeReply)),
    [conversation, beforeReply, keepBoard],
  );
  const boarded = playing ? boardAt(steps, reach) : undefined;
  const boardKey = boarded ? entry!.id + '/' + boarded.id : settledBoard?.key;
  const boardVisible = boarded?.show ?? settledBoard?.show;
  const board = useRef(onBoard);
  const appliedBoard = useRef<{ key: string; show: boolean } | null>(null);
  useEffect(() => {
    board.current = onBoard;
  });
  // An explicit Stop leaves the live board where the learner stopped. A plain
  // re-render (or draining the last cue) must also respect a manual minimize.
  useEffect(() => {
    if (stoppedHere || failed || !boardKey || boardVisible === undefined) return;
    if (appliedBoard.current?.key === boardKey && appliedBoard.current.show === boardVisible)
      return;
    appliedBoard.current = { key: boardKey, show: boardVisible };
    board.current?.(boardVisible);
  }, [boardKey, boardVisible, stoppedHere, failed]);

  // A click pauses the telling where it is, voice, bubble and board together; the reply
  // keeps arriving into the buffer meanwhile. A second click goes on from the same place.
  const togglePause = () => {
    const state = run.current;
    if (!state || !active) return;
    const paused = !active.paused;
    if (paused) {
      state.buffer.pause();
      ttsRef.current.pause();
    } else {
      state.buffer.resume();
      ttsRef.current.resume();
    }
    setStage((now) => (now ? { ...now, paused } : now));
  };
  const failedNarration =
    active && tts.failedNarration?.messageId === active.id ? tts.failedNarration : null;
  const retryNarration = () => {
    if (!failedNarration || run.current?.id !== failedNarration.messageId) return;
    if (active?.paused) togglePause();
    tts.retryNarration();
  };

  // Reported character by character: the pane shows exactly what the bubble does, so a
  // sentence never rests a few characters short while it is being read out.
  const step = steps[head];
  const source = step && projected.find((part) => part.id === step.id);
  const preceding =
    !source && playing && head > 0
      ? steps.slice(0, head).findLast((item) => projected.some((part) => part.id === item.id))
      : undefined;
  const saved = entry?.continuationStart !== undefined ? entry.displayCursor : undefined;
  const startingCursor = playing && head < 0 && saved?.replyId === entry?.id ? saved : undefined;
  const toldPart = playing
    ? (source?.part ??
      projected.find((item) => item.id === preceding?.id)?.part ??
      (startingCursor
        ? entry!.parts.findIndex((part) => part.id === startingCursor.partId)
        : (entry?.continuationStart ?? 0) - 1))
    : -1;
  // A canonical legacy receipt may remove the source part before it has finished
  // playing. Show that actual text wherever the learner has the conversation open.
  const displaced = playing && !source && step?.kind === 'say' ? active.text : undefined;
  const revealed =
    playing && step?.kind === 'say' && step.text ? active.text.length / step.text.length : 0;
  const passage = step?.kind === 'say' ? step.passage : undefined;
  const said = !source
    ? 1
    : passage
      ? passage.from + revealed * (passage.to - passage.from)
      : step?.kind === 'say' && source.kind === 'say' && source.text.length > step.text.length
        ? (source.text.length - step.text.length + active!.text.length) / source.text.length
        : revealed;
  const cursor =
    playing && !continuation && entry
      ? (startingCursor ?? replyDisplayCursor(entry, { id: entry.id, part: toldPart, said }))
      : undefined;
  const told = useRef(onTold);
  useLayoutEffect(() => {
    told.current = onTold;
  });
  const progressId = cursor?.replyId;
  const cursorPart = cursor?.partId;
  const cursorOffset = cursor?.offset;
  useLayoutEffect(() => {
    told.current?.(
      progressId && cursorPart !== undefined
        ? {
            id: progressId,
            part: toldPart,
            said,
            displaced,
            retryCommandId,
            cursor: { replyId: progressId, partId: cursorPart, offset: cursorOffset },
          }
        : null,
    );
  }, [progressId, toldPart, said, displaced, retryCommandId, cursorPart, cursorOffset]);
  useEffect(() => () => told.current?.(null), []);

  const say = segment?.say;
  const handoff = say && say.id.endsWith(':continue');
  const restingReview = playing || handoff ? undefined : recoveredReviewSpeech(entry);
  const restingPart = !playing && say?.passage ? entry?.parts[say.part] : undefined;
  let displayedSpeech:
    | { id: string; text: string; markdown?: string; streaming?: boolean }
    | undefined =
    restingReview ??
    (say && playing && steps[head]?.id === say.id
      ? {
          ...say,
          text: active.text,
          markdown:
            say.markdown === undefined ? undefined : revealedMarkdown(say.markdown, revealed),
          streaming: true,
        }
      : say && restingPart?.kind === 'text'
        ? { ...say, text: spokenText(restingPart.text), markdown: restingPart.text }
        : say);
  if (!displayedSpeech && active && previous?.priorSpeech.length) {
    // A tool-only takeover can still be registering the answer. Its action card
    // belongs under the words the learner has just heard, until the retry speaks.
    displayedSpeech = {
      id: previous.id + ':last-speech',
      text: spokenText(previous.priorSpeech.at(-1)!),
      markdown: previous.priorSpeech.at(-1),
    };
  }
  if (handoff && displayedSpeech) {
    // The host adds a spoken button hint to the tutor's closing words. Keep those
    // words readable while the hint is revealed, without queuing them for speech again.
    const previous = (continuation ? projected : steps).findLast(
      (step) => step.kind === 'say' && step.part < say.part,
    );
    const closing = previous && entry?.parts[previous.part];
    if (closing?.kind === 'text')
      displayedSpeech = {
        ...displayedSpeech,
        text: spokenText(closing.text) + '\n\n' + displayedSpeech.text,
        markdown: closing.text + '\n\n' + (displayedSpeech.markdown ?? displayedSpeech.text),
      };
  }
  return {
    /** A live reply is being told; otherwise the bubble rests on the last thing said. */
    playing,
    paused: playing && active.paused,
    failedNarration,
    retryingNarration: !!active && !active.paused && tts.retryingNarration?.messageId === active.id,
    retryNarration,
    togglePause,
    /** Ends the telling of this reply where it is; what is left of it is not told later. */
    stop: () => {
      if (!telling && !stoppedHere && !retry) return;
      setRetry(null);
      // An accepted retry can still be awaiting its first entry when the learner presses Stop.
      setInterruption({ turn: inputTurn, commandId: retry?.commandId ?? retryCommandId });
      stop();
    },
    // The host attributes a response to the learner's command. Only the tab that issued it
    // may catch up if the first snapshot already shows it completed.
    // The callback expires on Stop, scope change, rejection, a newer retry, or unmount.
    beginRetry: (commandId: string) => {
      const request = {
        commandId,
        stageKey,
        previous: last?.id,
        previousCommand: last?.retryCommandId,
        input: currentInput,
        accepted: false,
      };
      setRetry(request);
      return (accepted: boolean) =>
        setRetry((current) =>
          current !== request ? current : accepted ? { ...request, accepted } : null,
        );
    },
    speaker,
    /**
     * The piece of text in the bubble, as far as the playhead has revealed it; none while the
     * reply has only called tools so far.
     */
    speech: displayedSpeech,
    /** The calls that follow that text which the telling has reached, in order. */
    tools: !segment
      ? []
      : playing
        ? steps
            .slice(segment.from, head + 1)
            .flatMap((step) => (step.kind === 'say' ? [] : [step.tool]))
        : segment.tools,
    /** Everything so far has been told and the reply is still being produced. */
    waiting: playing && !complete && head >= steps.length - 1,
    /** What the role has written that the telling has not reached: not on the board yet. */
    hidden: new Set(
      playing ? writes.flatMap((write) => (write.index > head ? write.ids : [])) : [],
    ),
    /** Wipes the role has made that the telling has not reached: the board is still as it was. */
    clears: playing ? writes.filter((write) => write.clear && write.index > head).length : 0,
    /** Elements the role has since taken off the board that the telling has not reached. */
    kept: new Set(
      playing
        ? steps.flatMap((step, index) =>
            step.kind === 'board' && index > head ? (step.removes ?? []) : [],
          )
        : [],
    ),
    audio,
  };
}

/**
 * The telling as a component, so the voice and the buffer are mounted only where the role is
 * a companion and never for a stage without one.
 */
export function Narrated({
  conversation,
  stageKey,
  children,
  ...handlers
}: Parameters<typeof useNarration>[2] & {
  conversation: LearningConversationEntry[];
  stageKey: string;
  children: (narration: ReturnType<typeof useNarration>) => ReactNode;
}) {
  return children(useNarration(conversation, stageKey, handlers));
}
