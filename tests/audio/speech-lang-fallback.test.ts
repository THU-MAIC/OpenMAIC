import { describe, expect, it } from 'vitest';

import { fallbackSpeechLangs } from '@/lib/audio/browser-speech-text';
import { fakeVoice } from '../helpers/fake-speech-synthesis';

describe('fallbackSpeechLangs', () => {
  it('offers the installed languages of the same family, in voice-list order', () => {
    const voices = [fakeVoice('cn', 'zh-CN'), fakeVoice('tw', 'zh-TW'), fakeVoice('en', 'en-US')];
    expect(fallbackSpeechLangs('zh-HK', voices)).toEqual(['zh-CN', 'zh-TW']);
  });

  it('never offers the language that just failed', () => {
    const voices = [fakeVoice('cn', 'zh-CN'), fakeVoice('tw', 'zh-TW')];
    expect(fallbackSpeechLangs('zh-TW', voices)).toEqual(['zh-CN']);
    expect(fallbackSpeechLangs('zh-cn', voices)).toEqual(['zh-TW']);
  });

  it('keeps a language family together', () => {
    const voices = [fakeVoice('us', 'en-US'), fakeVoice('gb', 'en-GB'), fakeVoice('cn', 'zh-CN')];
    expect(fallbackSpeechLangs('en-AU', voices)).toEqual(['en-US', 'en-GB']);
    expect(fallbackSpeechLangs('de-DE', voices)).toEqual([]);
  });

  it('does not cross language families: the wrong voice is not a fallback', () => {
    expect(fallbackSpeechLangs('zh-TW', [fakeVoice('us', 'en-US')])).toEqual([]);
    expect(fallbackSpeechLangs('en-US', [fakeVoice('cn', 'zh-CN')])).toEqual([]);
    expect(fallbackSpeechLangs('vi-VN', [fakeVoice('cn', 'zh-CN')])).toEqual([]);
  });

  it('treats Cantonese (yue) as Chinese and lists it after Mandarin', () => {
    const voices = [
      fakeVoice('yue', 'yue-Hant-HK'),
      fakeVoice('cn', 'zh-CN'),
      fakeVoice('hk', 'zh-HK'),
    ];
    expect(fallbackSpeechLangs('zh-HK', voices)).toEqual(['zh-CN', 'yue-Hant-HK']);
    expect(fallbackSpeechLangs('yue-Hant-HK', voices)).toEqual(['zh-CN', 'zh-HK']);
  });

  it('dedupes language tags that differ only in case', () => {
    const voices = [fakeVoice('a', 'en-US'), fakeVoice('b', 'EN-us')];
    expect(fallbackSpeechLangs('en-GB', voices)).toEqual(['en-US']);
  });

  it('is empty for an unknown or empty language tag', () => {
    expect(fallbackSpeechLangs('', [fakeVoice('us', 'en-US')])).toEqual([]);
    expect(fallbackSpeechLangs('   ', [fakeVoice('us', 'en-US')])).toEqual([]);
  });

  it('ignores voices without a language tag', () => {
    const voices = [{ voiceURI: 'urn:x', name: 'x', lang: '' } as SpeechSynthesisVoice];
    expect(fallbackSpeechLangs('zh-HK', voices)).toEqual([]);
  });
});
