import { StreamBuffer } from '@/lib/buffer/stream-buffer';
import type { useDiscussionTTS } from '@/lib/hooks/use-discussion-tts';
import type {
  ClassroomChatFragment as Fragment,
  ClassroomChatPosition as Position,
} from '@/runtime/contract/generated/sdk';

export type Speech = Pick<
  ReturnType<typeof useDiscussionTTS>,
  'handleSegmentSealed' | 'shouldHold' | 'pause' | 'resume' | 'cleanup'
>;

// One growable utterance. Sealing starts TTS immediately, even if the buffer
// hasn't reached the text yet. Don't enqueue the next utterance until onDone.
export class Utterance {
  private readonly buffer: StreamBuffer;
  private readonly spans: { fragment: Fragment; start: number; end: number }[] = [];
  private span = 0;
  private length = 0;
  private shown = 0;
  sealed = false;

  constructor(
    readonly first: Fragment,
    speech: Speech,
    reveal: (position: Position, caption: string) => void,
    done: () => void,
  ) {
    const { messageId, agentId } = first;
    const identity = (part: string) => first.seq + '-' + first.event + '-' + part;
    this.buffer = new StreamBuffer({
      onTextReveal: (_message, _part, text) => {
        const offset = text.length;
        if (offset <= this.shown || /[\uD800-\uDBFF]$/.test(text)) return;
        this.shown = offset;
        while (this.spans[this.span].end < offset) this.span++;
        const { fragment, start } = this.spans[this.span];
        reveal({ seq: fragment.seq, event: fragment.event, offset: offset - start }, text);
      },
      onSegmentSealed: (id, part, text, speaker) =>
        speech.handleSegmentSealed(id, identity(part), text, speaker),
      // One utterance can contain several narration chunks. Completing just
      // the first chunk must not release the following board action.
      shouldHoldAfterReveal: (id, part) => speech.shouldHold(id, part && identity(part)).holding,
      onDone: done,
      onAgentStart() {},
      onAgentEnd() {},
      onActionReady() {},
      onLiveSpeech() {},
      onSpeechProgress() {},
      onThinking() {},
      onCueUser() {},
      onError() {},
    });
    this.buffer.pushAgentStart({ messageId, agentId, agentName: agentId });
    this.buffer.start();
  }

  append(fragment: Fragment, offset: number) {
    const start = this.length - offset;
    this.length = start + fragment.text.length;
    this.spans.push({ fragment, start, end: this.length });
    this.buffer.pushText(fragment.messageId, fragment.text.slice(offset), fragment.agentId);
  }

  seal() {
    if (this.sealed) return;
    this.sealed = true;
    this.buffer.sealSegment();
    this.buffer.pushDone({ totalAgents: 1, totalActions: 0 });
  }

  pause() {
    this.buffer.pause();
  }
  resume() {
    this.buffer.resume();
  }
  dispose() {
    this.buffer.shutdown();
  }
}
