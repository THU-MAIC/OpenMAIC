import { describe, expect, it } from 'vitest';

import { clearLocalStorageKeepingImportState } from '@/lib/device-storage/clear-local-cache';
import enUS from '@/lib/i18n/locales/en-US.json';
import zhCN from '@/lib/i18n/locales/zh-CN.json';

/** A Map-backed `Storage` with the enumeration the clear walks. */
function mapStorage(storage: Map<string, string>): Storage {
  return {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear(),
  };
}

describe('general settings: local storage helper and usage section copy', () => {
  it('keeps the pre-server learner key, the import ledger, model settings waiting for import and, while the import is pending, the pre-runtime quiz keys', () => {
    const storage = new Map<string, string>([
      ['maic:device:runtime.learnerKey', '"anon:legacy-device"'],
      ['maic:device:playback-cursor:stage-1', '{}'],
      ['maic:legacy-import:v3', '{"version":3}'],
      ['maic:legacy-import:model-settings', '{"slots":{}}'],
      ['maic:legacy-import:v1:anon:owner-a', '{"version":1}'],
      ['settings-storage', '{}'],
      ['quizDraft:scene-1', '{}'],
      ['quizAnswers:scene-1', '{}'],
      ['quizResults:scene-1', '[]'],
      ['quizAttemptId:scene-1', 'attempt-1'],
    ]);

    clearLocalStorageKeepingImportState(mapStorage(storage));

    expect([...storage.entries()]).toEqual([
      ['maic:device:runtime.learnerKey', '"anon:legacy-device"'],
      ['maic:legacy-import:v3', '{"version":3}'],
      ['maic:legacy-import:model-settings', '{"slots":{}}'],
      ['quizDraft:scene-1', '{}'],
      ['quizAnswers:scene-1', '{}'],
      ['quizResults:scene-1', '[]'],
      ['quizAttemptId:scene-1', 'attempt-1'],
    ]);
  });

  it('deletes the pre-runtime quiz keys once the ledger records the import as complete', () => {
    const ledger = JSON.stringify({
      version: 3,
      browserId: '0123456789abcdef0123456789abcdef',
      failedRuns: 0,
      completedAt: 1,
      courses: {},
      folders: {},
    });
    const storage = new Map<string, string>([
      ['maic:legacy-import:v3', ledger],
      ['quizDraft:scene-1', '{}'],
      ['quizAttemptId:scene-1', 'attempt-1'],
    ]);

    clearLocalStorageKeepingImportState(mapStorage(storage));

    expect([...storage.entries()]).toEqual([['maic:legacy-import:v3', ledger]]);
  });

  it('clears everything when there is no pre-server learner key', () => {
    const storage = new Map<string, string>([['settings-storage', '{}']]);

    clearLocalStorageKeepingImportState(mapStorage(storage));

    expect(storage.size).toBe(0);
  });

  it('titles the usage section simply as Usage without cache clearing', () => {
    expect(enUS.settings.grouped.storage).toBe('Usage');
    expect(zhCN.settings.grouped.storage).toBe('用量');
  });
});
