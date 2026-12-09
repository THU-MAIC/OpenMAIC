import { describe, it, expect } from 'vitest';

import { detectSpeechLang, resolveBrowserVoice } from '@/lib/audio/browser-speech-text';

describe('detectSpeechLang', () => {
  it('detects Chinese by CJK ratio', () => {
    expect(detectSpeechLang('光合作用是植物生长的基础')).toBe('zh-CN');
  });

  it.each(['zh-TW', 'zh-CN', 'zh-HK', 'zh-Hant-TW'])(
    'preserves the Chinese interface locale %s for Chinese text',
    (locale) => {
      expect(detectSpeechLang('你好，這是一段測試語音。', locale)).toBe(locale);
    },
  );

  it('still detects Vietnamese ahead of a Chinese interface locale', () => {
    expect(detectSpeechLang('Xin chào cả lớp!', 'zh-TW')).toBe('vi-VN');
  });

  it('detects Vietnamese by decisive letters (đ/ơ/ư/ê/ô)', () => {
    expect(detectSpeechLang('Xin chào cả lớp!')).toBe('vi-VN');
    expect(detectSpeechLang('Quang hợp ở thực vật diễn ra như thế nào?')).toBe('vi-VN');
    expect(detectSpeechLang('Hôm nay thầy rất vui được đồng hành cùng các em')).toBe('vi-VN');
  });

  it('detects Vietnamese by ă/â density without decisive letters', () => {
    expect(detectSpeechLang('Anh ăn cơm với cá và canh chua')).toBe('vi-VN');
  });

  it('falls back to en-US for plain English', () => {
    expect(detectSpeechLang('Photosynthesis is how plants grow')).toBe('en-US');
    expect(detectSpeechLang('OK.')).toBe('en-US');
    expect(detectSpeechLang('')).toBe('en-US');
  });

  it('does not misclassify French as Vietnamese', () => {
    expect(detectSpeechLang('Bonjour le monde')).toBe('en-US');
    expect(detectSpeechLang('café au lait')).toBe('en-US');
  });

  it('uses the runtime locale when the text has no strong language signal', () => {
    expect(detectSpeechLang('Guten Morgen', 'de-DE')).toBe('de-DE');
    expect(detectSpeechLang('OK.', 'zh-TW')).toBe('zh-TW');
    expect(detectSpeechLang('', 'de-DE')).toBe('de-DE');
    expect(detectSpeechLang('光合作用是植物生长的基础', 'de-DE')).toBe('zh-CN');
    expect(detectSpeechLang('Xin chào cả lớp!', 'de-DE')).toBe('vi-VN');
  });

  it('keeps an explicitly selected browser voice ahead of text and UI language', () => {
    const voice = { voiceURI: 'English voice', lang: 'en-GB' } as SpeechSynthesisVoice;
    expect(
      resolveBrowserVoice([voice], voice.voiceURI, '光合作用是植物生长的基础', 'de-DE'),
    ).toEqual({ voice, lang: 'en-GB' });
    expect(resolveBrowserVoice([voice], 'default', 'Guten Morgen', 'de-DE')).toEqual({
      voice: null,
      lang: 'de-DE',
    });
    expect(
      resolveBrowserVoice([voice], voice.voiceURI, '你好，這是一段測試語音。', 'zh-TW'),
    ).toEqual({ voice, lang: 'en-GB' });
    expect(resolveBrowserVoice([voice], 'default', '你好，這是一段測試語音。', 'zh-TW')).toEqual({
      voice: null,
      lang: 'zh-TW',
    });
  });

  it('binds an installed Cantonese voice for a Hong Kong interface', () => {
    const mandarin = { voiceURI: 'cn', lang: 'zh-CN' } as SpeechSynthesisVoice;
    const cantonese = { voiceURI: 'yue', lang: 'yue-Hant-HK' } as SpeechSynthesisVoice;
    const hongKong = { voiceURI: 'hk', lang: 'zh-HK' } as SpeechSynthesisVoice;

    expect(resolveBrowserVoice([mandarin, cantonese], 'default', '你好。', 'zh-HK')).toEqual({
      voice: cantonese,
      lang: 'yue-Hant-HK',
    });
    // An exact zh-HK voice wins over a yue one.
    expect(resolveBrowserVoice([cantonese, hongKong], 'default', '你好。', 'zh-HK').voice).toBe(
      hongKong,
    );
    // Other Chinese interfaces keep their own default: no Cantonese substitution.
    expect(resolveBrowserVoice([mandarin, cantonese], 'default', '你好。', 'zh-TW')).toEqual({
      voice: null,
      lang: 'zh-TW',
    });
    // An explicit voice still wins.
    expect(
      resolveBrowserVoice([mandarin, cantonese], mandarin.voiceURI, '你好。', 'zh-HK').voice,
    ).toBe(mandarin);
  });
});
