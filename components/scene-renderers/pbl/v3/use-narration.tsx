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
  withAdjacentThinking,
  type NarrationProgress,
  type NarrationTarget,
  type NarrationStep,
} from '@/lib/pbl/v3/narration';
import { renderedNarrationText } from '@/lib/pbl/v3/narration-speech';
import { usePresentedBoard } from './use-presented-board';
import type { LearningView, TeachingTurnReference } from '@/lib/pbl/v3/types';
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

type ReadingPosition = { cursor?: NarrationProgress['cursor'] };

interface NarrationOptions {
  roleVoices?: LearningView['roleVoices'];
  files?: LearningView['files'];
  journey?: LearningView['state']['journey'];
  /** The host can reconstruct the board at a committed write. */
  versionedBoard?: boolean;
  canPointAt?: (target: NarrationTarget, liveCue?: string) => boolean;
  /** The host's active input, including the time before the first assistant frame. */
  turnRef?: TeachingTurnReference;
  nextInstruction?: string;
  nextActionLabel?: string;
  completionConfirmation?: string;
  /** The role points at code or at the running application, or stops pointing. */
  onPoint?: (point: NarrationTarget | null, liveCue?: string) => void;
  /** The role brings the whiteboard into view, or puts it away. */
  onBoard?: (show: boolean) => void;
  /** How far the telling has got, for whatever else shows the same conversation. */
  onTold?: (told: NarrationProgress | null) => void;
}

export function useNarration(
  conversation: LearningConversationEntry[],
  stageKey: string,
  options: NarrationOptions,
) {
  const { roleVoices, journey } = options;
  const ttsMuted = useSettingsStore((state) => state.ttsMuted);
  const [audio, setAudio] = useState<AudioIndicatorState>('idle');
  const { tts: target } = useModelCapabilities();
  const agents = useMemo(
    () => pblNarrators(roleVoices, target, journey),
    [roleVoices, target, journey],
  );
  const tts = useDiscussionTTS({
    resumableNarration: journey === 'four-stage',
    enabled: !ttsMuted,
    agents,
    onAudioStateChange: (_agent, state) => setAudio(state),
  });
  return useReading(conversation, stageKey, options, tts, audio);
}

/**
 * Tells the role's reply through the classroom's own pacing layer. The stream fills a
 * StreamBuffer as fast as it comes; the buffer's one playhead walks it as the classroom
 * does. In four-stage lessons, text and presentation actions share a reading position.
 * Stable passages feed a separate audio queue that can finish or recover in its own time.
 * The bubble, the tool line under it, the whiteboard and the pointer all follow that one
 * playhead. History rests on its last word. A reply seen live, or one attributed by the
 * host to a retry accepted in this mounted lesson, can start playback.
 */
function useReading(
  conversation: LearningConversationEntry[],
  stageKey: string,
  {
    onPoint,
    canPointAt,
    versionedBoard = false,
    onBoard,
    onTold,
    files,
    journey,
    turnRef,
    nextInstruction,
    nextActionLabel,
    completionConfirmation,
  }: NarrationOptions,
  tts?: ReturnType<typeof useDiscussionTTS>,
  audio: AudioIndicatorState = 'idle',
) {
  const { t, locale } = useI18n();
  const acknowledgement = t('pblV3.journey.acceptedResponse');
  const readingPaced = journey === 'four-stage';
  const speed = useSettingsStore((state) => state.playbackSpeed);
  const ttsRef = useRef(tts);
  const canContinue = useRef(!!nextInstruction);
  const speechContext = useRef({ files, locale });
  // Last text or action actually reached by this learner's reading position.
  const [stage, setStage] = useState<{
    id: string;
    head: string | null;
    text: string;
    /** Source position actually revealed at this tick. Later Markdown deltas cannot move it. */
    source?: { partId: string; offset: number };
  } | null>(null);
  const [pause, setPause] = useState<{
    owner: string;
    progress?: NarrationProgress;
    /** A running tool at the cursor can settle while the learner is paused. */
    steps: readonly NarrationStep[];
    head: number;
  } | null>(null);
  const [audioPauseOwner, setAudioPauseOwner] = useState<string | null>(null);
  const abandonedBoardReply = useRef<{ id: string; stageKey: string } | null>(null);
  const run = useRef<{
    id: string;
    turn: string;
    owner: string;
    entry: LearningConversationEntry;
    drained: boolean;
    continuation?: string;
    retryCursor?: NarrationProgress['cursor'];
    position: ReadingPosition;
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
    previousHost?: string;
    priorPosition?: ReadingPosition;
    input?: string;
    accepted: boolean;
  } | null>(null);
  const [question, setQuestion] = useState<{
    commandId: string;
    stageKey: string;
    previousUser?: string;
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
  const observed = useRef<{ stageKey: string; host: TeachingTurnReference } | null>(null);
  const watched = observed.current?.stageKey === stageKey ? observed.current.host : null;
  const host = turnRef ?? watched;
  const hostKey = host && JSON.stringify([stageKey, host.sessionId, host.inputSeq]);
  const hostReply =
    !!host &&
    !!latestReply?.id.startsWith(host.sessionId + ':') &&
    latestReply.inputId === host.inputSeq;
  const observedInput =
    hostReply && watched?.sessionId === host.sessionId && watched.inputSeq === host.inputSeq;
  const hostFinished = hostReply && latestReply?.status !== 'running';
  // A persisted user message proves that this page's command was accepted even
  // when its HTTP acknowledgement was lost or the first reply frame was final.
  const learner = conversation.findLast((item) => item.speaker === 'user');
  // Live view IDs are prefixed by their owning role session, including sessions
  // restored from older hosts. A command receipt alone cannot match another session.
  const sessionPrefix = learner?.id.slice(0, learner.id.indexOf(':') + 1);
  const answeredQuestion =
    !!question &&
    question.stageKey === stageKey &&
    learner?.commandId === question.commandId &&
    latestReply?.inputId !== undefined &&
    learner.inputId === latestReply.inputId &&
    !!sessionPrefix &&
    latestReply.id.startsWith(sessionPrefix) &&
    !retryCommandId;
  useLayoutEffect(() => {
    if (
      question &&
      (question.stageKey !== stageKey ||
        (learner &&
          learner.commandId !== question.commandId &&
          learner.id !== question.previousUser))
    )
      setQuestion(null);
  }, [question, stageKey, learner]);
  const localRetry = !!retry && retry.stageKey === stageKey && retry.commandId === retryCommandId;
  // A retry reuses its original inputId, while the active host token identifies
  // the retry event. Its command ID bridges those frames when the run finishes first.
  const observedRetry =
    localRetry &&
    !!watched &&
    hostKey !== retry.previousHost &&
    latestReply?.id.startsWith(watched.sessionId + ':');
  const previous = run.current;
  // A retry reuses its source input. Only a newly observed host turn can lend it
  // a pause taken before the first frame; the failed attempt's pause stays behind.
  const observedOwner = (observedInput && !retryCommandId) || observedRetry;
  const owner =
    (turnRef || observedOwner ? hostKey : null) ??
    (previous?.turn === turn ? previous?.owner : undefined) ??
    turn;
  const paused = !!owner && pause?.owner === owner;
  const voicePaused = paused || (!!owner && audioPauseOwner === owner);

  useLayoutEffect(() => {
    if (turnRef && !hostFinished) observed.current = { stageKey, host: turnRef };
    else if (!observedOwner) observed.current = null;
  }, [turnRef, stageKey, observedOwner, hostFinished]);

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
  // A provider failure closes the source. This page may still have a buffer of
  // durable words, including one the learner paused before its first character.
  const readableFailure =
    readingPaced &&
    latestReply?.status === 'failed' &&
    (paused || (previous?.turn === turn && previous?.entry.status === 'failed')) &&
    latestReply.parts.some((part) => part.kind === 'text' && part.text.trim()) &&
    (previous?.turn === turn || observedInput || observedRetry || answeredQuestion);
  const discardOnFailure = failed && !readableFailure;
  const retryCursor = localRetry
    ? retry.priorPosition?.cursor
    : previous?.turn === turn
      ? previous?.retryCursor
      : undefined;
  const saved =
    entry?.continuationStart !== undefined ? (retryCursor ?? entry.displayCursor) : undefined;
  useLayoutEffect(() => {
    // An old failed entry can still be the last frame while a new question is queued.
    const ended = discardOnFailure && (!turnRef || observedInput);
    if (pause && (!paused || ended)) setPause(null);
    if (audioPauseOwner && (audioPauseOwner !== owner || ended)) setAudioPauseOwner(null);
  }, [pause, paused, audioPauseOwner, owner, discardOnFailure, turnRef, observedInput]);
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
    !discardOnFailure &&
    ((resumedAttempt && (previous?.id !== entry?.id || previous?.turn !== turn)) ||
      entry?.status === 'running' ||
      ((answeredQuestion || (observedInput && !retryCommandId)) &&
        (entry?.status === 'succeeded' || readableFailure) &&
        previous?.turn !== turn) ||
      (entry && previous?.turn === turn && previous.id !== entry.id))
      ? entry?.id
      : undefined;
  const speaker = entry?.speaker;
  const active =
    stage && entry?.id === stage.id && previous?.turn === turn && !discardOnFailure ? stage : null;
  const waitingForRetry =
    readingPaced &&
    localRetry &&
    !retry.accepted &&
    !superseded &&
    entry?.status === 'succeeded' &&
    previous?.turn !== turn;
  const telling = !!active || !!live || waitingForRetry;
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
    for (const step of entry
      ? continuationSteps(entry, projected, { files, locale }, saved)
      : projected) {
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
  }, [projected, queued, telling, previous, turn, entry, continuation, files, locale, saved]);
  const segments = useMemo(() => narrationSegments(steps), [steps]);
  const writes = useMemo(() => boardWrites(steps), [steps]);
  useLayoutEffect(() => {
    ttsRef.current = tts;
    canContinue.current = !!nextInstruction;
    speechContext.current = { files, locale };
  });

  const stop = () => {
    const state = run.current;
    if (readingPaced && state && !state.drained)
      abandonedBoardReply.current = { id: state.id, stageKey };
    state?.buffer.shutdown();
    run.current = null;
    ttsRef.current?.cleanup();
    setStage(null);
  };
  const stopRef = useRef(stop);
  useEffect(() => {
    stopRef.current = stop;
  });

  useLayoutEffect(() => {
    if (run.current && (run.current.turn !== turn || discardOnFailure)) stopRef.current();
    if (answeredQuestion) setQuestion(null);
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
    lastRun?.buffer.shutdown();
    // Worker takeovers and a late handoff are still the same teaching reply. Reading
    // can move on to them while a previously queued clip is still playing.
    if (lastRun?.turn !== turn) ttsRef.current?.cleanup();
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
            if (words) ttsRef.current?.handleSegmentSealed(id, step.id, words, speaker ?? null);
            // Muted, or no voice for this role: the playhead holds for reading time instead.
            if (!readingPaced)
              state.reading =
                !words || ttsRef.current?.shouldHold().holding
                  ? null
                  : {
                      id: step.id,
                      since: Date.now(),
                      ms: readingTime(
                        step.markdown === undefined ? words : renderedNarrationText(step.markdown),
                      ),
                    };
          }
          const part = state.entry.parts[step.part];
          setStage((now) => {
            const previous = now?.id === id && now.head === head ? now : null;
            if (previous?.text === revealed) return previous;
            let source;
            if (readingPaced && part?.kind === 'text' && (part.id === step.id || step.passage)) {
              const from = (step.passage?.from ?? 0) * part.text.length;
              const end = (step.passage?.to ?? 1) * part.text.length;
              const before = previous?.source?.partId === part.id ? previous : null;
              // Only this tick's newly revealed characters may move the source cursor.
              // A just-appended link or code block can change the source/text ratio.
              const offset = Math.min(end, Math.max(from, before?.source?.offset ?? from));
              const revealedBefore = before?.text.length ?? 0;
              const fraction =
                (revealed.length - revealedBefore) / Math.max(1, step.text.length - revealedBefore);
              source = {
                partId: part.id,
                offset: offset + (end - offset) * Math.min(1, Math.max(0, fraction)),
              };
            }
            return { id, head, text: revealed, source };
          });
        },
        async onActionReady(_message, action, signal) {
          // The call is shown being made, and the playhead stays on it until it is done:
          // only then is what it drew on the board, and it is given its beat to be seen.
          const head = action.actionId;
          if (!mine() || signal.aborted) return;
          setStage({ id, head, text: '' });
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
        shouldHoldAfterReveal: readingPaced
          ? undefined
          : () => {
              const state = mine();
              const hold = ttsRef.current?.shouldHold() ?? { holding: false, segmentDone: 0 };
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
      owner: owner ?? turn,
      entry,
      drained: false,
      continuation: lateHandoff,
      retryCursor,
      position: {},
      queued: new Map(),
      openText: null,
      done: false,
      says: [],
      voiced: resumed?.voiced ?? new Map(),
      priorSpeech,
      reading: null,
    };
    if (paused) buffer.pause();
    if (voicePaused) ttsRef.current?.pause();
    if (readingPaced) buffer.setPlaybackRate(speed);
    buffer.start();
    setStage({ id, head: lateHandoff ?? null, text: '' });
  }, [
    live,
    lateHandoff,
    turn,
    discardOnFailure,
    retryCursor,
    entry,
    speaker,
    resumedAttempt,
    stoppedHere,
    owner,
    paused,
    voicePaused,
    readingPaced,
    speed,
    answeredQuestion,
  ]);
  useEffect(() => {
    if (readingPaced) run.current?.buffer.setPlaybackRate(speed);
  }, [readingPaced, speed]);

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
      ttsRef.current?.cleanup();
    },
    [stageKey],
  );

  const playing = !!active;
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
  // A receipt can change the current step into a completed draw or pointer without
  // moving its index. Pause holds the steps seen at the click as well as their index.
  const shownSteps = paused ? pause.steps : steps;
  const shownHead = paused ? pause.head : head;
  const boardCursor = usePresentedBoard({
    enabled: versionedBoard,
    stage: stageKey,
    turn: inputTurn,
    conversation,
    entryId: entry?.id,
    steps: shownSteps,
    head: shownHead,
    reading: telling,
    freeze: stoppedHere || failed || (!!retry && !superseded && retry.commandId === retryCommandId),
  });

  const pointed = playing ? pointerAt(shownSteps, shownHead) : undefined;
  const pointKey = entry && pointed ? entry.id + '/' + pointed.id : undefined;
  const point = useRef({ onPoint, target: pointed?.target });
  useEffect(() => {
    point.current = { onPoint, target: pointed?.target };
  });
  useEffect(() => {
    point.current.onPoint?.(point.current.target ?? null, pointKey);
  }, [pointKey]);
  useEffect(() => () => point.current.onPoint?.(null), []);

  // The playhead owns this reply. Earlier completed replies also have a resting
  // board: restore it on re-entry unless this reader skipped the end of that reply.
  const beforeReply = telling && !continuation ? entry?.id : undefined;
  // A local continuation already has a board. Restoring history while its first
  // frame waits for the command receipt would reopen a board the learner closed.
  const keepBoard =
    entry?.continuationStart !== undefined &&
    (telling ||
      (!!retry && retry.commandId === entry.retryCommandId) ||
      (!!previous && previous.turn === turn));
  const lastBoardDecision = useRef<{
    stage: string;
    source?: string;
    live: boolean;
    cue?: { key: string; show?: boolean };
  }>(undefined);
  const boardDecision = useMemo(() => {
    const prior = lastBoardDecision.current;
    if (paused && prior?.stage === stageKey) return prior;
    const resolve = (reachable?: typeof canPointAt) => {
      if (playing && entry) {
        const live = boardAt(
          shownSteps,
          shownHead,
          reachable && ((target, id) => reachable(target, entry.id + '/' + id)),
        );
        if (live) return { live: true, cue: { key: entry.id + '/' + live.id, show: live.show } };
      }
      return {
        live: false,
        cue: keepBoard ? undefined : settledBoardCue(conversation, beforeReply, reachable),
      };
    };
    const { cue: source, live } = resolve();
    // An active pointer may first land when the learner opens its target. Once it
    // lands, or once it is history, layout changes cannot replay that cue.
    if (
      source &&
      prior?.stage === stageKey &&
      prior.source === source.key &&
      (!live || prior.cue?.key === source.key)
    )
      return prior.live === live ? prior : { ...prior, live };
    const cue = source?.show === false && canPointAt ? resolve(canPointAt).cue : source;
    return { stage: stageKey, source: source?.key, cue, live };
  }, [
    stageKey,
    paused,
    playing,
    entry,
    shownSteps,
    shownHead,
    keepBoard,
    conversation,
    beforeReply,
    canPointAt,
  ]);
  useLayoutEffect(() => {
    lastBoardDecision.current = boardDecision;
  }, [boardDecision]);
  const boardKey = boardDecision.cue?.key;
  const boardVisible = boardDecision.cue?.show;
  // After a failed turn, only its local reader can still present a saved board cue.
  const canPresentBoard = !stoppedHere && (!failed || (readableFailure && boardDecision.live));
  const board = useRef(onBoard);
  const appliedBoard = useRef<{ key: string; show: boolean } | null>(null);
  useEffect(() => {
    board.current = onBoard;
  });
  // An explicit Stop leaves the live board where the learner stopped. A plain
  // re-render (or draining the last cue) must also respect a manual minimize.
  useEffect(() => {
    if (!canPresentBoard || !boardKey || boardVisible === undefined) return;
    const abandoned = abandonedBoardReply.current;
    if (
      !boardDecision.live &&
      abandoned?.stageKey === stageKey &&
      boardKey.startsWith(abandoned.id + '/')
    )
      return;
    if (appliedBoard.current?.key === boardKey && appliedBoard.current.show === boardVisible)
      return;
    appliedBoard.current = { key: boardKey, show: boardVisible };
    board.current?.(boardVisible);
  }, [boardKey, boardVisible, boardDecision.live, stageKey, canPresentBoard]);

  const soundBelongsHere = !!previous && previous.turn === turn && !discardOnFailure;
  const failedNarration = soundBelongsHere ? (tts?.failedNarration ?? null) : null;
  const hasAudio = soundBelongsHere && !!tts?.shouldHold().holding;
  const canPauseReading = !!(owner && ((turnRef && !hostFinished) || playing || live));
  const canPause = canPauseReading || !!(owner && (hasAudio || paused));
  const togglePause = () => {
    if (!canPause || !owner) return;
    if (paused) {
      run.current?.buffer.resume();
      if (audioPauseOwner !== owner) ttsRef.current?.resume();
      setPause(null);
    } else {
      run.current?.buffer.pause();
      ttsRef.current?.pause();
      setPause({ owner, progress, steps, head });
    }
  };
  const toggleAudioPause = () => {
    if (!owner || paused) return;
    if (audioPauseOwner === owner) {
      setAudioPauseOwner(null);
      ttsRef.current?.resume();
    } else if (hasAudio) {
      setAudioPauseOwner(owner);
      ttsRef.current?.pause();
    }
  };
  const retryNarration = () => {
    if (!failedNarration) return;
    if (!paused && audioPauseOwner === owner) {
      setAudioPauseOwner(null);
      ttsRef.current?.resume();
    }
    tts?.retryNarration();
  };

  const step = steps[head];
  const source = step && projected.find((part) => part.id === step.id);
  const preceding =
    !source && playing && head > 0
      ? steps.slice(0, head).findLast((item) => projected.some((part) => part.id === item.id))
      : undefined;
  const presenting = playing || !!live || waitingForRetry;
  const startingCursor = presenting && head < 0 && saved?.replyId === entry?.id ? saved : undefined;
  const toldPart = presenting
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
  const revealedSource =
    active?.source && entry?.parts[toldPart]?.id === active.source.partId
      ? { replyId: entry.id, partId: active.source.partId, offset: Math.ceil(active.source.offset) }
      : undefined;
  const readingCursor =
    onTold && presenting && !continuation && entry
      ? (startingCursor ?? revealedSource ?? replyDisplayCursor(entry, { part: toldPart, said }))
      : undefined;
  const cursor =
    readingPaced && readingCursor && entry && !displaced && !waitingForRetry
      ? withAdjacentThinking(entry, readingCursor)
      : readingCursor;
  const told = useRef(onTold);
  useLayoutEffect(() => {
    told.current = onTold;
  });
  const progressId = cursor?.replyId;
  const cursorPart = cursor?.partId;
  const cursorOffset = cursor?.offset;
  const currentProgress = useMemo<NarrationProgress | undefined>(
    () =>
      progressId && cursorPart !== undefined
        ? {
            id: progressId,
            part: toldPart,
            said,
            displaced,
            retryCommandId,
            cursor: { replyId: progressId, partId: cursorPart, offset: cursorOffset },
          }
        : undefined,
    [progressId, toldPart, said, displaced, retryCommandId, cursorPart, cursorOffset],
  );
  // Later deltas can change the ratio of visible text to Markdown source. While
  // paused the screen keeps the exact committed source position of the click.
  const progress = paused && pause.progress?.id === entry?.id ? pause.progress : currentProgress;
  useLayoutEffect(() => {
    const current = run.current;
    if (current && current.turn === turn) current.position.cursor = progress?.cursor;
    told.current?.(progress ?? null);
  }, [progress, turn]);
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
    boardCursor,
    /** A live reply is being told; otherwise the bubble rests on the last thing said. */
    playing,
    paused,
    canPause,
    canPauseReading,
    audioPaused: voicePaused,
    toggleAudioPause,
    failedNarration,
    retryingNarration: soundBelongsHere && !voicePaused && !!tts?.retryingNarration,
    retryNarration,
    togglePause,
    /** Ends the telling of this reply where it is; what is left of it is not told later. */
    stop: () => {
      if (!canPause && !stoppedHere && !retry) return;
      setPause(null);
      setAudioPauseOwner(null);
      setRetry(null);
      setQuestion(null);
      // An accepted retry can still be awaiting its first entry when the learner presses Stop.
      setInterruption({ turn: inputTurn, commandId: retry?.commandId ?? retryCommandId });
      stop();
    },
    // The host attributes a response to the learner's command. Only the tab that issued it
    // may catch up if the first snapshot already shows it completed.
    // The callback expires on Stop, scope change, rejection, a newer retry, or unmount.
    beginQuestion: (commandId: string) => {
      setQuestion({ commandId, stageKey, previousUser: learner?.id });
      return (accepted: boolean) => {
        if (!accepted)
          setQuestion((current) => (current?.commandId === commandId ? null : current));
      };
    },
    beginRetry: (commandId: string) => {
      const request = {
        commandId,
        stageKey,
        previous: last?.id,
        previousCommand: last?.retryCommandId,
        previousHost: hostKey ?? undefined,
        // The old reader can keep revealing saved words until its replacement
        // arrives. Take its last displayed position when the new attempt takes over.
        priorPosition: last?.status === 'failed' ? run.current?.position : undefined,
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

type NarrationProps = NarrationOptions & {
  /** A text-only workbench still presents the same paced transcript. */
  speechEnabled?: boolean;
  conversation: LearningConversationEntry[];
  stageKey: string;
  children: (narration: ReturnType<typeof useNarration>) => ReactNode;
};

function ReadingOnly({ conversation, stageKey, children, ...options }: NarrationProps) {
  return children(useReading(conversation, stageKey, options));
}

function ReadingWithVoice({ conversation, stageKey, children, ...options }: NarrationProps) {
  return children(useNarration(conversation, stageKey, options));
}

/** A text-only classroom has the same reading controls without mounting any
 * voice configuration, synthesis, or shared browser audio playback. */
export function Narrated(props: NarrationProps) {
  return props.speechEnabled === false ? (
    <ReadingOnly {...props} />
  ) : (
    <ReadingWithVoice {...props} />
  );
}
