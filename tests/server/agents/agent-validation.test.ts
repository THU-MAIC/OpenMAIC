import { describe, expect, it } from 'vitest';

import { parseAgentBody } from '@/lib/server/agents/http';

const agent = {
  id: 'tutor',
  name: 'Tutor',
  role: 'teacher',
  persona: '',
  avatar: '',
  color: '',
  allowedActions: [],
  priority: 5,
};
const voiceConfig = { providerId: 'openai-tts', voiceId: 'alloy' };
const voiceDesign = { identity: '', texture: '', delivery: '' };

async function check(body: string, pathId?: string) {
  const result = await parseAgentBody(
    new Request('http://localhost/api/agents', { method: 'POST', body }),
    new Headers(),
    pathId,
  );
  if (result.ok) return result.agent;
  const { error } = await result.response.json();
  return `${result.response.status} ${error.code} ${error.message}`;
}
const create = (fields: Record<string, unknown>) =>
  check(JSON.stringify({ agent: { ...agent, ...fields } }));

async function answers(cases: Record<string, Record<string, unknown>>) {
  const entries = Object.entries(cases);
  const results = await Promise.all(entries.map(([, fields]) => create(fields)));
  return Object.fromEntries(entries.map(([name], index) => [name, results[index]]));
}

describe('the agent a request carries', () => {
  it('accepts an agent as it is, without trimming or defaults', async () => {
    expect(await create({})).toEqual(agent);
    const full = {
      name: ' Tutor ',
      priority: 0.5,
      allowedActions: [' x '],
      voiceConfig: { ...voiceConfig, modelId: 'm' },
      voiceDesign: { ...voiceDesign, gender: 'female' },
    };
    expect(await create(full)).toEqual({ ...agent, ...full });
  });

  it('answers with the first problem, in the order of the fields', async () => {
    expect(
      await answers({
        'missing name': { name: undefined },
        'empty name': { name: '' },
        'long name': { name: 'n'.repeat(201) },
        // 150 emoji are 300 UTF-16 units.
        'long name in UTF-16 units': { name: '😀'.repeat(150) },
        'name before role': { role: 1, name: 1 },
        'long role': { role: 'r'.repeat(65) },
        'long persona': { persona: 'p'.repeat(32_001) },
        'long avatar': { avatar: 'a'.repeat(2_049) },
        'color type': { color: null },
        'long color': { color: 'c'.repeat(65) },
        'actions type': { allowedActions: 'wb_open' },
        'empty action': { allowedActions: ['a', ''] },
        'too many actions': { allowedActions: Array(65).fill('a') },
        'priority type': { priority: '5' },
        'low priority': { priority: -1 },
        'high priority': { priority: 100.5 },
        'voice config type': { voiceConfig: null },
        'voice provider': { voiceConfig: { voiceId: 'a' } },
        'voice model': { voiceConfig: { ...voiceConfig, modelId: '' } },
        'long voice': { voiceConfig: { ...voiceConfig, voiceId: 'v'.repeat(257) } },
        'voice extra': { voiceConfig: { ...voiceConfig, apiKey: 'x' } },
        'voice design': { voiceDesign: { ...voiceDesign, identity: 'i'.repeat(501) } },
        'voice design gender': { voiceDesign: { ...voiceDesign, gender: 'neutral' } },
        'one unknown key': { isDefault: true },
        'unknown keys': { isDefault: true, createdAt: 1 },
        'id before unknown keys': { id: 'a b', extra: 1 },
        'missing id': { id: undefined },
        'long id': { id: 'i'.repeat(129) },
      }),
    ).toMatchInlineSnapshot(`
      {
        "actions type": "400 INVALID_AGENT allowedActions: Invalid input: expected array, received string",
        "color type": "400 INVALID_AGENT color: Invalid input: expected string, received null",
        "empty action": "400 INVALID_AGENT allowedActions.1: Too small: expected string to have >=1 characters",
        "empty name": "400 INVALID_AGENT name: Too small: expected string to have >=1 characters",
        "high priority": "400 INVALID_AGENT priority: Too big: expected number to be <=100",
        "id before unknown keys": "400 INVALID_AGENT id: an agent id is 1-128 letters, digits, "_" or "-"",
        "long avatar": "400 INVALID_AGENT avatar: Too big: expected string to have <=2048 characters",
        "long color": "400 INVALID_AGENT color: Too big: expected string to have <=64 characters",
        "long id": "400 INVALID_AGENT id: an agent id is 1-128 letters, digits, "_" or "-"",
        "long name": "400 INVALID_AGENT name: Too big: expected string to have <=200 characters",
        "long name in UTF-16 units": "400 INVALID_AGENT name: Too big: expected string to have <=200 characters",
        "long persona": "400 INVALID_AGENT persona: Too big: expected string to have <=32000 characters",
        "long role": "400 INVALID_AGENT role: Too big: expected string to have <=64 characters",
        "long voice": "400 INVALID_AGENT voiceConfig.voiceId: Too big: expected string to have <=256 characters",
        "low priority": "400 INVALID_AGENT priority: Too small: expected number to be >=0",
        "missing id": "400 INVALID_AGENT id: Invalid input: expected string, received undefined",
        "missing name": "400 INVALID_AGENT name: Invalid input: expected string, received undefined",
        "name before role": "400 INVALID_AGENT name: Invalid input: expected string, received number",
        "one unknown key": "400 INVALID_AGENT Unrecognized key: "isDefault"",
        "priority type": "400 INVALID_AGENT priority: Invalid input: expected number, received string",
        "too many actions": "400 INVALID_AGENT allowedActions: Too big: expected array to have <=64 items",
        "unknown keys": "400 INVALID_AGENT Unrecognized keys: "isDefault", "createdAt"",
        "voice config type": "400 INVALID_AGENT voiceConfig: Invalid input: expected object, received null",
        "voice design": "400 INVALID_AGENT voiceDesign.identity: Too big: expected string to have <=500 characters",
        "voice design gender": "400 INVALID_AGENT voiceDesign.gender: Invalid option: expected one of "male"|"female"",
        "voice extra": "400 INVALID_AGENT voiceConfig: Unrecognized key: "apiKey"",
        "voice model": "400 INVALID_AGENT voiceConfig.modelId: Too small: expected string to have >=1 characters",
        "voice provider": "400 INVALID_AGENT voiceConfig.providerId: Invalid input: expected string, received undefined",
      }
    `);
  });

  it('refuses keys that name Object.prototype members', async () => {
    const withKey = (key: string) =>
      check(`{"agent":${JSON.stringify(agent).slice(0, -1)},"${key}":{"name":"x"}}}`);
    expect(await withKey('__proto__')).toBe('400 INVALID_AGENT Unrecognized key: "__proto__"');
    expect(await withKey('constructor')).toBe('400 INVALID_AGENT Unrecognized key: "constructor"');
  });

  it('checks an update without its id, and an unusable path id as an unknown agent', async () => {
    const { id: _id, ...fields } = agent;
    expect(await check(JSON.stringify({ agent: fields }), 'tutor')).toEqual(agent);
    expect(await check(JSON.stringify({ agent: { ...fields, name: '' } }), 'tutor')).toBe(
      '400 INVALID_AGENT name: Too small: expected string to have >=1 characters',
    );
    expect(await check(JSON.stringify({ agent: fields }), 'a b')).toBe(
      '404 AGENT_NOT_FOUND no such agent',
    );
  });
});
