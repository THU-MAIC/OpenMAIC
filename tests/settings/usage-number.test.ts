import { describe, expect, it } from 'vitest';
import { formatUsageNumber } from '@/lib/utils/usage-number';

describe('formatUsageNumber', () => {
  it('formats counts compactly in English and keeps small numbers whole', () => {
    expect(formatUsageNumber(0, 'en-US')).toBe('0');
    expect(formatUsageNumber(42.4, 'en-US')).toBe('42');
    expect(formatUsageNumber(999, 'en-US')).toBe('999');
    expect(formatUsageNumber(1_000, 'en-US')).toBe('1K');
    expect(formatUsageNumber(12_345, 'en-US')).toBe('12.3K');
    expect(formatUsageNumber(999_949, 'en-US')).toBe('1M');
    expect(formatUsageNumber(1_000_000, 'en-US')).toBe('1M');
    expect(formatUsageNumber(4_567_890, 'en-US')).toBe('4.57M');
  });

  it('adds a space before Chinese compact units and omits it for Japanese', () => {
    expect(formatUsageNumber(2_380_000, 'zh-CN')).toBe('238 万');
    expect(formatUsageNumber(2_380_000, 'ja-JP')).toBe('238万');
    expect(formatUsageNumber(9_500, 'zh-CN')).toBe('9,500');
  });
});
