import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import enUS from '@/lib/i18n/locales/en-US.json';
import zhHK from '@/lib/i18n/locales/zh-HK.json';
import zhTW from '@/lib/i18n/locales/zh-TW.json';
import { supportedLocales } from '@/lib/i18n/locales';

function flatten(value: unknown, keyPath = '', into = new Map<string, string>()) {
  if (typeof value === 'string') {
    into.set(keyPath, value);
    return into;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, keyPath ? `${keyPath}.${key}` : key, into);
    }
  }
  return into;
}

const interpolations = (value: string): string[] =>
  [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();

const readOverlay = (code: string) =>
  JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'lib/i18n/workbench-locales', `${code}.json`), 'utf8'),
  );

/**
 * Characters that only exist in Simplified Chinese: Traditional copy never uses
 * them, so one of them in a Traditional (Hong Kong) string is a leak from the
 * Simplified base rather than a translation choice.
 */
const SIMPLIFIED_ONLY = [
  '为',
  '这',
  '个',
  '设',
  '说',
  '时',
  '会',
  '学',
  '应',
  '该',
  '间',
  '门',
  '问',
  '题',
  '关',
  '开',
  '发',
  '现',
  '实',
  '际',
  '质',
  '变',
  '办',
  '务',
  '员',
  '单',
  '价',
  '车',
  '东',
  '书',
  '写',
  '听',
  '读',
  '选',
  '择',
  '确',
  '认',
  '让',
  '经',
  '过',
  '还',
  '进',
  '运',
  '动',
  '语',
  '对',
];

function simplifiedLeaks(value: unknown): string[] {
  const leaks: string[] = [];
  for (const [key, text] of flatten(value)) {
    if (SIMPLIFIED_ONLY.some((char) => text.includes(char))) leaks.push(key);
  }
  return leaks;
}

describe('zh-HK locale', () => {
  it('sits next to zh-TW without taking over the bare zh default', () => {
    const codes = supportedLocales.map((locale) => locale.code);
    expect(codes.indexOf('zh-HK')).toBe(codes.indexOf('zh-TW') + 1);
    expect(codes.filter((code) => code.startsWith('zh'))).toEqual(['zh-CN', 'zh-TW', 'zh-HK']);
  });

  it('defines the same keys as en-US, with the same interpolation variables', () => {
    const en = flatten(enUS);
    const hk = flatten(zhHK);

    expect([...en.keys()].filter((key) => !hk.has(key))).toEqual([]);
    expect([...hk.keys()].filter((key) => !en.has(key))).toEqual([]);
    for (const [key, value] of hk) {
      expect(value.trim(), `${key} is empty`).not.toBe('');
      expect(interpolations(value), `${key} changed its interpolations`).toEqual(
        interpolations(en.get(key)!),
      );
    }
  });

  it('starts from the Traditional copy rather than the Simplified one', () => {
    const tw = flatten(zhTW);
    const hk = flatten(zhHK);
    // A seed copy is identical; a translated one stays Traditional. Either way
    // the Hong Kong file never falls back to the Simplified base silently.
    expect(hk.size).toBe(tw.size);
    const identical = [...tw.keys()].filter((key) => hk.get(key) === tw.get(key)).length;
    expect(identical).toBeGreaterThan(tw.size / 2);
  });

  it('ships a workbench overlay that covers the zh-TW overlay exactly', () => {
    const hk = flatten(readOverlay('zh-HK'));
    const tw = flatten(readOverlay('zh-TW'));

    expect([...tw.keys()].filter((key) => !hk.has(key))).toEqual([]);
    expect([...hk.keys()].filter((key) => !tw.has(key))).toEqual([]);
    for (const [key, value] of hk) {
      expect(value.trim(), `${key} is empty`).not.toBe('');
      expect(interpolations(value), `${key} changed its interpolations`).toEqual(
        interpolations(tw.get(key)!),
      );
    }
  });

  it('keeps the workbench overlay free of Simplified characters', () => {
    expect(simplifiedLeaks(readOverlay('zh-HK'))).toEqual([]);
  });
});
