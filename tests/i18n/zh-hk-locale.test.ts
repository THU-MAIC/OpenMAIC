import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import enUS from '@/lib/i18n/locales/en-US.json';
import zhCN from '@/lib/i18n/locales/zh-CN.json';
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
 * Simplified source rather than a translation choice. Characters shared by both
 * scripts (`存`, `表`, `件`) are deliberately absent.
 */
const SIMPLIFIED_ONLY =
  '为这个设说时学会应该间门问题关开发现实际质变办务员单价车东书写听读选择确认让经过还进运动语对' +
  '错误载课试图结级约组织统备资讯络软盘与从儿长义乐头们华无旧显条来极样标检楼欢电画种积稳简类线练终给' +
  '职联脑节获营虽视览观规议记讲许论访证评译话请谁调谈谢财责败货费赔购转输边达迁远连适递邮释钟钱键闭闻' +
  '阅队阶阳阴阵陈险随隐难';

function simplifiedLeaks(value: unknown): string[] {
  const leaks: string[] = [];
  for (const [key, text] of flatten(value)) {
    const hit = [...new Set([...text].filter((char) => SIMPLIFIED_ONLY.includes(char)))];
    if (hit.length) leaks.push(`${key} (${hit.join('')})`);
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

  it('keeps the locale file free of Simplified characters', () => {
    expect(simplifiedLeaks(zhHK)).toEqual([]);
  });

  it('never ships Simplified copy where zh-TW already has Traditional', () => {
    const cn = flatten(zhCN);
    const tw = flatten(zhTW);
    const untranslated = [...flatten(zhHK)]
      .filter(([key, value]) => tw.get(key) !== cn.get(key) && value === cn.get(key))
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });
});
