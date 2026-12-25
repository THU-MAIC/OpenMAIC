import { describe, expect, it } from 'vitest';

import {
  checkModelConfigShape,
  ModelConfigError,
  parseModelConfig,
} from '@/lib/server/model-config/openmaic-yml';

/** The sentences an operator reads for a document, keyed by what is wrong with it. */
function issuesOf(documents: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(documents).map(([name, value]) => [name, checkModelConfigShape(value).issues]),
  );
}

const provider = (fields: Record<string, unknown>) => ({
  providers: { p: { preset: 'openai', ...fields } },
});
const slot = (assignment: unknown) => ({ slots: { llm: assignment } });

describe('the sentences for an invalid openmaic.yml', () => {
  it('names each top-level problem', () => {
    expect(
      issuesOf({
        'not a mapping': [],
        'wrong types': { providers: 'x', slots: [], sandbox: 1, lock: 5, allowUserKeys: 'yes' },
        'null sections': { providers: null, slots: null, lock: null },
        'one unknown key': { extra: 1 },
        'unknown keys after the known ones': { b: 1, allowUserKeys: 1, a: 2 },
        'inherited names are unknown keys': JSON.parse(
          '{"constructor":1,"__proto__":{"allowUserKeys":true},"toString":2}',
        ),
        policy: { policy: { allowUserKeys: false } },
        'lock list': { lock: ['llm', 3] },
        'lock word': { lock: 'some' },
      }),
    ).toMatchInlineSnapshot(`
      {
        "inherited names are unknown keys": [
          "(root): Unrecognized keys: "constructor", "__proto__", "toString"",
        ],
        "lock list": [
          "lock: expected "all" or a list of slots",
        ],
        "lock word": [
          "lock: expected "all" or a list of slots",
        ],
        "not a mapping": [
          "(root): expected a mapping",
        ],
        "null sections": [
          "providers: Invalid input: expected record, received null",
          "slots: Invalid input: expected record, received null",
          "lock: expected "all" or a list of slots",
        ],
        "one unknown key": [
          "(root): Unrecognized key: "extra"",
        ],
        "policy": [
          "policy: policy is not a setting; use the top-level allowUserKeys (allowUserKeys: false keeps users from adding providers)",
        ],
        "unknown keys after the known ones": [
          "allowUserKeys: Invalid input: expected boolean, received number",
          "(root): Unrecognized keys: "b", "a"",
        ],
        "wrong types": [
          "providers: Invalid input: expected record, received string",
          "slots: Invalid input: expected record, received array",
          "sandbox: Invalid input: expected object, received number",
          "lock: expected "all" or a list of slots",
          "allowUserKeys: Invalid input: expected boolean, received string",
        ],
      }
    `);
  });

  it('names each problem of a provider', () => {
    expect(
      issuesOf({
        'provider id': { providers: { Bad_Id: { preset: 'openai' }, ok: { preset: '' } } },
        'provider type': { providers: { p: null, q: 'x', r: [] } },
        'missing preset': { providers: { p: {} } },
        'unknown keys': provider({ url: 'x', key: 'y' }),
        strings: provider({ apiKey: '', baseUrl: '', proxy: 'nope' }),
        'string types': provider({ apiKey: 1, baseUrl: 2, proxy: null }),
        'empty models': provider({ models: [] }),
        'model types': provider({ models: 'gpt' }),
        'model entries': provider({
          models: ['ok', ' ', 3, {}, { id: ' ' }, { id: 'a', vision: 'yes' }, { id: 'a', x: 1 }],
        }),
        'model vision conflict': provider({
          models: [{ id: 'a', vision: true }, 'b', { id: 'a', vision: false }],
        }),
        'model vision conflict next to another problem': provider({
          apiKey: '',
          models: [{ id: 'a', vision: false }],
          modelVision: { a: true },
        }),
        'context windows': provider({
          modelContextWindows: { a: 0, b: -1, c: 1.5, d: '8', e: NaN, f: Infinity, ' ': 5 },
        }),
        'context window past the safe integers': provider({
          modelContextWindows: { a: 2 ** 53, b: -(2 ** 53), c: Number.MAX_SAFE_INTEGER },
        }),
        'context windows type': provider({ modelContextWindows: [1] }),
        'model vision': provider({ modelVision: { a: 1, '': true } }),
        credentials: provider({ credentials: { a: '', '': 'x', b: 2 } }),
        'option names': provider({
          options: { '1x': 1, apiKey: 'x', my_TOKEN: 'x', 'line\nbreak': 1 },
        }),
        'option values': provider({
          options: { a: 'x'.repeat(1025), b: null, c: NaN, d: Infinity, e: [], f: {} },
        }),
        'unsupported capabilities': provider({ unsupportedCapabilities: ['chat', 'smell'] }),
        'no unsupported capabilities': provider({ unsupportedCapabilities: [] }),
      }),
    ).toMatchInlineSnapshot(`
      {
        "context window past the safe integers": [
          "providers.p.modelContextWindows.a: Too big: expected int to be <=9007199254740991",
          "providers.p.modelContextWindows.b: Too small: expected int to be >=-9007199254740991",
          "providers.p.modelContextWindows.b: Too small: expected number to be >0",
        ],
        "context windows": [
          "providers.p.modelContextWindows.a: Too small: expected number to be >0",
          "providers.p.modelContextWindows.b: Too small: expected number to be >0",
          "providers.p.modelContextWindows.c: Invalid input: expected int, received number",
          "providers.p.modelContextWindows.d: Invalid input: expected number, received string",
          "providers.p.modelContextWindows.e: Invalid input: expected number, received NaN",
          "providers.p.modelContextWindows.f: Invalid input: expected number, received number",
          "providers.p.modelContextWindows. : Invalid key in record",
        ],
        "context windows type": [
          "providers.p.modelContextWindows: Invalid input: expected record, received array",
        ],
        "credentials": [
          "providers.p.credentials.a: Too small: expected string to have >=1 characters",
          "providers.p.credentials.: Invalid key in record",
          "providers.p.credentials.b: Invalid input: expected string, received number",
        ],
        "empty models": [
          "providers.p.models: Too small: expected array to have >=1 items",
        ],
        "missing preset": [
          "providers.p.preset: Invalid input: expected string, received undefined",
        ],
        "model entries": [
          "providers.p.models.1: Too small: expected string to have >=1 characters",
          "providers.p.models.2: Invalid input",
          "providers.p.models.3: Invalid input",
          "providers.p.models.4.id: Too small: expected string to have >=1 characters",
          "providers.p.models.5: Invalid input",
          "providers.p.models.6: Invalid input",
        ],
        "model types": [
          "providers.p.models: Invalid input: expected array, received string",
        ],
        "model vision": [
          "providers.p.modelVision.a: Invalid input: expected boolean, received number",
          "providers.p.modelVision.: Invalid key in record",
        ],
        "model vision conflict": [
          "providers.p.models.2.vision: conflicting vision declaration for this model",
        ],
        "model vision conflict next to another problem": [
          "providers.p.apiKey: Too small: expected string to have >=1 characters",
        ],
        "no unsupported capabilities": [
          "providers.p.unsupportedCapabilities: Too small: expected array to have >=1 items",
        ],
        "option names": [
          "providers.p.options.1x: Invalid key in record",
          "providers.p.options.apiKey: Invalid key in record",
          "providers.p.options.my_TOKEN: Invalid key in record",
          "providers.p.options.line
      break: Invalid key in record",
        ],
        "option values": [
          "providers.p.options.a: Too big: expected string to have <=1024 characters",
          "providers.p.options.b: Invalid input",
          "providers.p.options.c: Invalid input",
          "providers.p.options.d: Invalid input",
          "providers.p.options.e: Invalid input",
          "providers.p.options.f: Invalid input",
        ],
        "provider id": [
          "providers.Bad_Id: Invalid key in record",
          "providers.ok.preset: Too small: expected string to have >=1 characters",
        ],
        "provider type": [
          "providers.p: Invalid input: expected object, received null",
          "providers.q: Invalid input: expected object, received string",
          "providers.r: Invalid input: expected object, received array",
        ],
        "string types": [
          "providers.p.apiKey: Invalid input: expected string, received number",
          "providers.p.baseUrl: Invalid input: expected string, received number",
          "providers.p.proxy: Invalid input: expected string, received null",
        ],
        "strings": [
          "providers.p.apiKey: Too small: expected string to have >=1 characters",
          "providers.p.baseUrl: Invalid URL",
          "providers.p.proxy: Invalid URL",
        ],
        "unknown keys": [
          "providers.p: Unrecognized keys: "url", "key"",
        ],
        "unsupported capabilities": [
          "providers.p.unsupportedCapabilities.1: Invalid option: expected one of "chat"|"tts"|"asr"|"image"|"video"|"webSearch"|"webFetch"|"document"",
        ],
      }
    `);
  });

  it('names each problem of a voice list', () => {
    const voices = (list: unknown) => provider({ voices: list });
    expect(
      issuesOf({
        empty: voices([]),
        type: voices({}),
        'missing fields': voices([{}]),
        blank: voices([{ id: ' ', name: '', language: ' ' }]),
        'too long': voices([
          { id: 'i'.repeat(257), name: 'n'.repeat(257), language: 'l'.repeat(65) },
        ]),
        // 200 emoji are 400 UTF-16 units: lengths count units, not characters.
        'too long in UTF-16 units': voices([{ id: 'a', name: '😀'.repeat(200) }]),
        delimiter: voices([{ id: 'a::b', name: 'n' }]),
        'two problems of one id': voices([{ id: '::'.repeat(200), name: 'n' }]),
        gender: voices([{ id: 'a', name: 'n', gender: 'other' }]),
        'unknown key': voices([{ id: 'a', name: 'n', url: 'x' }]),
        'repeated after trimming': voices([
          { id: 'a', name: 'n' },
          { id: ' a ', name: 'm' },
        ]),
        'repeated next to a too long name': voices([
          { id: 'a', name: 'n'.repeat(257) },
          { id: 'a', name: 'm' },
        ]),
        'repeated next to a wrong type': voices([
          { id: 'a', name: 1 },
          { id: 'a', name: 'm' },
        ]),
        'too many': voices(
          Array.from({ length: 1001 }, (_, index) => ({ id: `v${index}`, name: 'n' })),
        ),
      }),
    ).toMatchInlineSnapshot(`
      {
        "blank": [
          "providers.p.voices.0.id: Too small: expected string to have >=1 characters",
          "providers.p.voices.0.name: Too small: expected string to have >=1 characters",
          "providers.p.voices.0.language: Too small: expected string to have >=1 characters",
        ],
        "delimiter": [
          "providers.p.voices.0.id: voice id must not contain the roster binding delimiter ::",
        ],
        "empty": [
          "providers.p.voices: Too small: expected array to have >=1 items",
        ],
        "gender": [
          "providers.p.voices.0.gender: Invalid option: expected one of "male"|"female"|"neutral"",
        ],
        "missing fields": [
          "providers.p.voices.0.id: Invalid input: expected string, received undefined",
          "providers.p.voices.0.name: Invalid input: expected string, received undefined",
        ],
        "repeated after trimming": [
          "providers.p.voices: voice ids must be unique",
        ],
        "repeated next to a too long name": [
          "providers.p.voices.0.name: Too big: expected string to have <=256 characters",
          "providers.p.voices: voice ids must be unique",
        ],
        "repeated next to a wrong type": [
          "providers.p.voices.0.name: Invalid input: expected string, received number",
        ],
        "too long": [
          "providers.p.voices.0.id: Too big: expected string to have <=256 characters",
          "providers.p.voices.0.name: Too big: expected string to have <=256 characters",
          "providers.p.voices.0.language: Too big: expected string to have <=64 characters",
        ],
        "too long in UTF-16 units": [
          "providers.p.voices.0.name: Too big: expected string to have <=256 characters",
        ],
        "too many": [
          "providers.p.voices: Too big: expected array to have <=1000 items",
        ],
        "two problems of one id": [
          "providers.p.voices.0.id: Too big: expected string to have <=256 characters",
          "providers.p.voices.0.id: voice id must not contain the roster binding delimiter ::",
        ],
        "type": [
          "providers.p.voices: Invalid input: expected array, received object",
        ],
        "unknown key": [
          "providers.p.voices.0: Unrecognized key: "url"",
        ],
      }
    `);
  });

  it('names each problem of a slot at its own path', () => {
    expect(
      issuesOf({
        number: slot(3),
        list: slot([]),
        missing: slot(undefined),
        reference: slot('Not A Ref'),
        'blank model id': slot('p: '),
        'missing model': slot({}),
        'object reference': slot({ model: 'p: ', fallback: 'UPPER:x' }),
        'reference type': slot({ model: 5, fallback: null }),
        'unknown key': slot({ model: 'p:m', temperature: 1 }),
        api: slot({ model: 'p:m', api: '' }),
        'context window': slot({ model: 'p:m', contextWindow: 0 }),
        'thinking type': slot({ model: 'p:m', thinking: 'high' }),
        thinking: slot({
          model: 'p:m',
          thinking: {
            mode: 'x',
            effort: 'x',
            level: 'x',
            enabled: 1,
            budgetTokens: -1,
            excludeReasoningOutput: 'no',
            other: 1,
          },
        }),
      }),
    ).toMatchInlineSnapshot(`
      {
        "api": [
          "slots.llm.api: Too small: expected string to have >=1 characters",
        ],
        "blank model id": [
          "slots.llm: model id must not be blank",
        ],
        "context window": [
          "slots.llm.contextWindow: Too small: expected number to be >0",
        ],
        "list": [
          "slots.llm: expected null, "providerId:modelId" or a mapping",
        ],
        "missing": [
          "slots.llm: expected null, "providerId:modelId" or a mapping",
        ],
        "missing model": [
          "slots.llm.model: Invalid input: expected string, received undefined",
        ],
        "number": [
          "slots.llm: expected null, "providerId:modelId" or a mapping",
        ],
        "object reference": [
          "slots.llm.model: model id must not be blank",
          "slots.llm.fallback: expected "providerId:modelId" (or "providerId" for its default model)",
        ],
        "reference": [
          "slots.llm: expected "providerId:modelId" (or "providerId" for its default model)",
        ],
        "reference type": [
          "slots.llm.model: Invalid input: expected string, received number",
          "slots.llm.fallback: Invalid input: expected string, received null",
        ],
        "thinking": [
          "slots.llm.thinking.mode: Invalid option: expected one of "default"|"disabled"|"enabled"|"auto"",
          "slots.llm.thinking.effort: Invalid option: expected one of "none"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max"|"ultra"",
          "slots.llm.thinking.level: Invalid option: expected one of "minimal"|"low"|"medium"|"high"",
          "slots.llm.thinking.enabled: Invalid input: expected boolean, received number",
          "slots.llm.thinking.budgetTokens: Too small: expected number to be >0",
          "slots.llm.thinking.excludeReasoningOutput: Invalid input: expected boolean, received string",
          "slots.llm.thinking: Unrecognized key: "other"",
        ],
        "thinking type": [
          "slots.llm.thinking: Invalid input: expected object, received string",
        ],
        "unknown key": [
          "slots.llm: Unrecognized key: "temperature"",
        ],
      }
    `);
  });

  it('names each problem of the sandbox section', () => {
    const sandbox = (fields: Record<string, unknown>) => ({ sandbox: fields });
    expect(
      issuesOf({
        types: sandbox({
          enabled: 'yes',
          provider: 'other',
          connectionId: 1,
          apiUrl: 1,
          domain: null,
          template: 1,
          desktopTemplate: 1,
          lifetimeMs: '1',
          maxActive: NaN,
          maxActivePerOwner: Infinity,
          apiKey: 1,
          extra: 1,
        }),
        formats: sandbox({
          connectionId: 'a b',
          apiUrl: 'http://api.example',
          domain: 'https://e2b.app',
          template: 'a b',
          desktopTemplate: 'a\nb',
        }),
        'too long': sandbox({
          apiUrl: `https://${'a'.repeat(2050)}`,
          domain: `${'a'.repeat(260)}.dev`,
          template: 't'.repeat(257),
          apiKey: 'k'.repeat(4097),
        }),
        'limits below': sandbox({ lifetimeMs: 59_999, maxActive: 0, maxActivePerOwner: 0 }),
        'limits above': sandbox({ lifetimeMs: 3_600_001, maxActive: 101, maxActivePerOwner: 21 }),
        'whole numbers': sandbox({ lifetimeMs: 60_000.5, maxActive: 1e300 }),
        'per owner': sandbox({ maxActive: 1, maxActivePerOwner: 2 }),
        'enabled without its fields': sandbox({ enabled: true, domain: 'other.example' }),
        'enabled with blank fields': sandbox({
          enabled: true,
          maxActive: 1,
          maxActivePerOwner: 2,
          template: ' ',
          apiKey: ' ',
        }),
      }),
    ).toMatchInlineSnapshot(`
      {
        "enabled with blank fields": [
          "sandbox.maxActivePerOwner: must not exceed maxActive",
          "sandbox.template: required when sandbox.enabled is true",
          "sandbox.apiKey: required when sandbox.enabled is true",
        ],
        "enabled without its fields": [
          "sandbox.apiUrl: required when sandbox.enabled is true",
          "sandbox.template: required when sandbox.enabled is true",
          "sandbox.apiKey: required when sandbox.enabled is true",
        ],
        "formats": [
          "sandbox.connectionId: invalid connection ID",
          "sandbox.apiUrl: expected an HTTPS origin without credentials, path, query or fragment",
          "sandbox.domain: expected a runtime domain without a scheme or path",
          "sandbox.template: invalid template ID",
          "sandbox.desktopTemplate: invalid template ID",
        ],
        "limits above": [
          "sandbox.lifetimeMs: Too big: expected number to be <=3600000",
          "sandbox.maxActive: Too big: expected number to be <=100",
          "sandbox.maxActivePerOwner: Too big: expected number to be <=20",
        ],
        "limits below": [
          "sandbox.lifetimeMs: Too small: expected number to be >=60000",
          "sandbox.maxActive: Too small: expected number to be >=1",
          "sandbox.maxActivePerOwner: Too small: expected number to be >=1",
        ],
        "per owner": [
          "sandbox.maxActivePerOwner: must not exceed maxActive",
        ],
        "too long": [
          "sandbox.apiUrl: Too big: expected string to have <=2048 characters",
          "sandbox.domain: Too big: expected string to have <=253 characters",
          "sandbox.template: Too big: expected string to have <=256 characters",
          "sandbox.apiKey: Too big: expected string to have <=4096 characters",
        ],
        "types": [
          "sandbox.enabled: Invalid input: expected boolean, received string",
          "sandbox.provider: Invalid input: expected "e2b-compatible"",
          "sandbox.connectionId: Invalid input: expected string, received number",
          "sandbox.apiUrl: Invalid input: expected string, received number",
          "sandbox.domain: Invalid input: expected string, received null",
          "sandbox.template: Invalid input: expected string, received number",
          "sandbox.desktopTemplate: Invalid input: expected string, received number",
          "sandbox.lifetimeMs: Invalid input: expected number, received string",
          "sandbox.maxActive: Invalid input: expected number, received NaN",
          "sandbox.maxActivePerOwner: Invalid input: expected number, received number",
          "sandbox.apiKey: Invalid input: expected string, received number",
          "sandbox: Unrecognized key: "extra"",
        ],
        "whole numbers": [
          "sandbox.lifetimeMs: Invalid input: expected int, received number",
          "sandbox.maxActive: Too big: expected int to be <=9007199254740991",
          "sandbox.maxActive: Too big: expected number to be <=100",
        ],
      }
    `);
  });

  it('lists more than eight problems, in the order of the fields', () => {
    const providers = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`p${index}`, { preset: 1 }]),
    );
    expect(checkModelConfigShape({ lock: 1, slots: slot(1).slots, providers }).issues).toEqual([
      ...Array.from(
        { length: 12 },
        (_, index) => `providers.p${index}.preset: Invalid input: expected string, received number`,
      ),
      'slots.llm: expected null, "providerId:modelId" or a mapping',
      'lock: expected "all" or a list of slots',
    ]);
  });

  it('describes the length of a value of the wrong type too', () => {
    expect(
      issuesOf({
        'text for a list': provider({ models: '' }),
        'list for text': { slots: { agent: { model: 'p:m', api: [] } } },
      }),
    ).toEqual({
      'text for a list': [
        'providers.p.models: Invalid input: expected array, received string',
        'providers.p.models: Too small: expected string to have >=1 characters',
      ],
      'list for text': [
        'slots.agent.api: Invalid input: expected string, received array',
        'slots.agent.api: Too small: expected array to have >=1 items',
      ],
    });
  });

  it('refuses to start with the same sentences', () => {
    let error: unknown;
    try {
      parseModelConfig('providers:\n  p: { preset: openai, baseUrl: x, color: red }\nlock: 1\n', {
        env: {},
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ModelConfigError);
    expect((error as Error).message).toMatchInlineSnapshot(`
      "Invalid model configuration in openmaic.yml:
        - providers.p.baseUrl: Invalid URL
        - providers.p: Unrecognized key: "color"
        - lock: expected "all" or a list of slots"
    `);
    expect(() => parseModelConfig('just text', { env: {} })).toThrow(
      '(root): Invalid input: expected object, received string',
    );
  });
});

describe('what a valid openmaic.yml becomes', () => {
  it('trims and normalises what it always did, and adds nothing', () => {
    const input = {
      providers: {
        p: {
          preset: ' openai ',
          apiKey: ' key ',
          baseUrl: ' https://api.example/v1 ',
          proxy: ' http://proxy.example:8080 ',
          models: [' a ', { id: ' b ', vision: true }, { id: 'c' }],
          modelContextWindows: { ' a ': 1000 },
          modelVision: { ' a ': false },
          credentials: { ' id ': ' secret ' },
          options: { backend: ' x ', rate: 1.5, on: false },
          voices: [{ id: ' v ', name: ' Voice ', language: ' en ', gender: 'neutral' }],
          unsupportedCapabilities: ['video'],
        },
        q: { preset: 'openai', apiKey: undefined, modelVision: {}, options: {} },
      },
      slots: {
        llm: 'p: a:b ',
        agent: { model: 'p: m ', fallback: 'p: n ', thinking: {}, api: ' x ', contextWindow: 5 },
        tts: null,
      },
      lock: ['llm'],
      allowUserKeys: false,
    };
    const before = structuredClone(input);
    const { config, issues } = checkModelConfigShape(input);
    expect(issues).toEqual([]);
    expect(config).toMatchInlineSnapshot(`
      {
        "allowUserKeys": false,
        "lock": [
          "llm",
        ],
        "providers": {
          "p": {
            "apiKey": " key ",
            "baseUrl": "https://api.example/v1",
            "credentials": {
              " id ": " secret ",
            },
            "modelContextWindows": {
              "a": 1000,
            },
            "modelVision": {
              "a": false,
              "b": true,
            },
            "models": [
              "a",
              "b",
              "c",
            ],
            "options": {
              "backend": " x ",
              "on": false,
              "rate": 1.5,
            },
            "preset": " openai ",
            "proxy": "http://proxy.example:8080",
            "unsupportedCapabilities": [
              "video",
            ],
            "voices": [
              {
                "gender": "neutral",
                "id": "v",
                "language": "en",
                "name": "Voice",
              },
            ],
          },
          "q": {
            "apiKey": undefined,
            "options": {},
            "preset": "openai",
          },
        },
        "slots": {
          "agent": {
            "api": " x ",
            "contextWindow": 5,
            "fallback": "p:n",
            "model": "p:m",
            "thinking": {},
          },
          "llm": "p:a:b",
          "tts": null,
        },
      }
    `);
    expect(input).toEqual(before);
    expect(config!.providers!.p).not.toBe(input.providers.p);
  });

  it('leaves an empty document empty', () => {
    expect(checkModelConfigShape({})).toEqual({ config: {}, issues: [] });
    expect(checkModelConfigShape({ lock: 'all' })).toEqual({ config: { lock: 'all' }, issues: [] });
  });

  it('fills the sandbox defaults, and no endpoint for another domain', () => {
    expect(checkModelConfigShape({ sandbox: {} }).config).toMatchInlineSnapshot(`
      {
        "sandbox": {
          "apiKey": "",
          "apiUrl": "https://api.e2b.dev",
          "connectionId": "my-installation",
          "desktopTemplate": "",
          "domain": "e2b.app",
          "enabled": false,
          "lifetimeMs": 300000,
          "maxActive": 5,
          "maxActivePerOwner": 1,
          "provider": "e2b-compatible",
          "template": "",
        },
      }
    `);
    expect(
      checkModelConfigShape({
        sandbox: { domain: ' other.example ', template: ' code ', apiKey: ' key ', maxActive: 7 },
      }).config,
    ).toMatchInlineSnapshot(`
      {
        "sandbox": {
          "apiKey": "key",
          "apiUrl": "",
          "connectionId": "my-installation",
          "desktopTemplate": "",
          "domain": "other.example",
          "enabled": false,
          "lifetimeMs": 300000,
          "maxActive": 7,
          "maxActivePerOwner": 1,
          "provider": "e2b-compatible",
          "template": "code",
        },
      }
    `);
    expect(checkModelConfigShape({ sandbox: { domain: ' e2b.app ' } }).config?.sandbox).toEqual(
      expect.objectContaining({ domain: 'e2b.app', apiUrl: 'https://api.e2b.dev' }),
    );
  });

  it('drops __proto__ keys of open maps without reading them', () => {
    const { config, issues } = checkModelConfigShape(
      JSON.parse(
        `{"providers":{"p":{"preset":"openai",
          "credentials":{"__proto__":1,"a":"b"},
          "options":{"__proto__":{"x":1},"a":1},
          "modelContextWindows":{"__proto__":"x","a":1},
          "modelVision":{" __proto__ ":true,"a":true}}}}`,
      ),
    );
    expect(issues).toEqual([]);
    const { credentials, options, modelContextWindows, modelVision } = config!.providers!.p;
    for (const map of [credentials, options, modelContextWindows, modelVision]) {
      expect(Object.keys(map!)).toEqual(['a']);
      expect(Object.getPrototypeOf(map)).toBe(Object.prototype);
    }
  });

  it('refuses __proto__ where the keys are fixed', () => {
    expect(
      issuesOf({
        provider: JSON.parse('{"providers":{"p":{"preset":"openai","__proto__":{"apiKey":"x"}}}}'),
        providers: JSON.parse('{"providers":{"__proto__":{"preset":1}}}'),
        slot: JSON.parse('{"slots":{"llm":{"model":"p:m","__proto__":{"api":"x"}}}}'),
      }),
    ).toMatchInlineSnapshot(`
      {
        "provider": [
          "providers.p: Unrecognized key: "__proto__"",
        ],
        "providers": [
          "providers.__proto__: invalid provider id",
        ],
        "slot": [
          "slots.llm: Unrecognized key: "__proto__"",
        ],
      }
    `);
  });
});
