import { describe, expect, it } from 'vitest';
import { composerAnswerFor, questionAnswerFor } from '@/lib/workbench/question-answer';

describe('composerAnswerFor', () => {
  it('records a chat-box message sent while a question waits as a free-text answer', () => {
    expect(composerAnswerFor({ key: 'e16' }, ' Go on ')).toEqual({
      questionSeq: 16,
      source: 'free_text',
      written: 'Go on',
    });
  });

  it('leaves a message sent with no open question unmarked', () => {
    expect(composerAnswerFor(null, 'Go on')).toBeUndefined();
  });

  it('sends nothing for a card key that names no event', () => {
    expect(composerAnswerFor({ key: 'opening-1' }, 'Go on')).toBeUndefined();
    expect(questionAnswerFor('opening-1', 'free_text')).toBeUndefined();
  });
});
