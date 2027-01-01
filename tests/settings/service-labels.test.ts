import { describe, expect, it } from 'vitest';

import { isManagedModel } from '@/components/settings/service-summary';
import { smoothPath } from '@/components/settings/usage-dashboard';
import { getProviderPreset, presetModels } from '@/lib/config/provider-presets';
import type { ProviderView } from '@/lib/model-settings/client';

const provider = (preset: string, models: { id: string; name: string }[]) =>
  ({
    id: preset,
    preset,
    source: 'workspace',
    capabilities: { chat: { models } },
  }) as unknown as ProviderView;

describe('what a service is called', () => {
  it('names an account plan with one model after the plan alone', () => {
    const one = [{ id: 'olive-chat', name: 'Olive Chat' }];
    expect(isManagedModel(provider('olive', one), 'chat')).toBe(true);
    expect(isManagedModel(provider('deepseek', one), 'chat')).toBe(false);
    expect(isManagedModel(provider('olive', [...one, { id: 'b', name: 'B' }]), 'chat')).toBe(false);
  });

  it('gives every Olive model a name of its own', () => {
    const preset = getProviderPreset('olive')!;
    for (const capability of ['chat', 'image', 'video', 'tts', 'asr'] as const) {
      for (const model of presetModels(preset, capability)) {
        expect(model.name, model.id).not.toBe(model.id);
      }
    }
  });
});

describe('the usage curve', () => {
  it('passes through its points and never leaves their range', () => {
    const path = smoothPath([100, 100, 0, 100], 30);
    expect(path.startsWith('M0,100')).toBe(true);
    const numbers = path.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    expect(numbers.slice(-2)).toEqual([30, 100]);
    const ys = numbers.filter((_, index) => index % 2 === 1);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...ys)).toBeLessThanOrEqual(100);
  });
});
