/**
 * Builds the OpenAPI document and the TypeScript SDK from the operation table
 * (`./routes.ts`). Pure: `./build.ts` formats, writes and checks the output.
 *
 * The SDK is plain TypeScript with no dependency, not even on TypeBox, so a
 * client can copy or publish it on its own. Its types are printed from the
 * same JSON Schema the OpenAPI document carries; the type sentinel test
 * (`tests/kernel/contract/sdk-types.test.ts`) checks that each one is
 * equivalent to the TypeBox `Static` type of its schema.
 */
import { readFileSync } from 'node:fs';

import { IDEMPOTENCY_KEY_HEADER, IdempotencyKey } from './schema/common';
import { PRINCIPAL_HEADER } from './schema/capabilities';
import { namedSchemas, operations, type OperationDefinition } from './routes';
import { CONTRACT_VERSION } from './version';

type JsonSchema = { [key: string]: unknown };

/** The enumerable JSON form of a TypeBox schema (TypeBox keeps its markers non-enumerable). */
function plain(schema: unknown): JsonSchema {
  return JSON.parse(JSON.stringify(schema)) as JsonSchema;
}

const namedByJson = new Map<string, string>();
for (const [name, schema] of Object.entries(namedSchemas)) {
  const key = JSON.stringify(plain(schema));
  const existing = namedByJson.get(key);
  if (existing) {
    throw new Error(`Named schemas ${existing} and ${name} are identical; drop one`);
  }
  namedByJson.set(key, name);
}

/** The name of a schema equal to a named one, unless it is `self`. */
function nameOf(schema: JsonSchema, self?: string): string | undefined {
  const name = namedByJson.get(JSON.stringify(schema));
  return name === self ? undefined : name;
}

// ── OpenAPI ────────────────────────────────────────────────────────────────

function withRefs(schema: JsonSchema, self?: string): JsonSchema {
  const name = nameOf(schema, self);
  if (name) return { $ref: `#/components/schemas/${name}` };
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' || key === 'patternProperties') {
      out[key] = Object.fromEntries(
        Object.entries(value as Record<string, JsonSchema>).map(([k, v]) => [k, withRefs(v)]),
      );
    } else if (key === 'anyOf' || key === 'allOf' || key === 'oneOf') {
      out[key] = (value as JsonSchema[]).map((item) => withRefs(item));
    } else if (key === 'items' || (key === 'additionalProperties' && typeof value === 'object')) {
      out[key] = withRefs(value as JsonSchema);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function parameters(operation: OperationDefinition): JsonSchema[] {
  const list: JsonSchema[] = [];
  for (const [location, object] of [
    ['path', operation.params],
    ['query', operation.query],
  ] as const) {
    if (!object) continue;
    const schema = plain(object);
    const required = new Set((schema.required as string[] | undefined) ?? []);
    for (const [name, property] of Object.entries(
      schema.properties as Record<string, JsonSchema>,
    )) {
      const { description, ...rest } = property;
      list.push({
        name,
        in: location,
        required: location === 'path' || required.has(name),
        ...(description ? { description } : {}),
        schema: withRefs(rest),
      });
    }
  }
  if (operation.command) {
    const { description, ...schema } = plain(IdempotencyKey);
    list.push({ name: 'Idempotency-Key', in: 'header', required: true, description, schema });
  }
  return list;
}

export function buildOpenApi(): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  for (const [operationId, operation] of Object.entries(operations) as [
    string,
    OperationDefinition,
  ][]) {
    const responses: Record<string, JsonSchema> = {};
    const { response } = operation;
    if (response.kind === 'json') {
      responses[String(response.status)] = {
        description: response.description,
        content: { 'application/json': { schema: withRefs(plain(response.schema)) } },
      };
    } else if (response.kind === 'bytes') {
      responses['200'] = { description: response.description, content: { '*/*': {} } };
    } else {
      responses['200'] = {
        description: `${response.description}. Each frame's \`data\` is one of the schemas below, as JSON.`,
        content: { 'text/event-stream': { schema: withRefs(plain(response.frame)) } },
      };
    }
    for (const status of [401, ...operation.errors]) {
      responses[String(status)] = {
        description: status === 401 ? 'Missing or invalid credential' : 'Refused',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } },
      };
    }
    const params = parameters(operation);
    const content =
      operation.method === 'PUT' && !operation.body
        ? { 'application/octet-stream': {} }
        : operation.body && { 'application/json': { schema: withRefs(plain(operation.body)) } };
    (paths[operation.path] ??= {})[operation.method.toLowerCase()] = {
      operationId,
      tags: [operation.tag],
      summary: operation.summary,
      ...(operation.description ? { description: operation.description } : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(content
        ? {
            requestBody: {
              ...(operation.maxBodyBytes
                ? { description: `At most ${operation.maxBodyBytes} bytes.` }
                : {}),
              required: true,
              content,
            },
          }
        : {}),
      responses,
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'OpenMAIC Runtime',
      version: CONTRACT_VERSION,
      description:
        'The public contract of the OpenMAIC Runtime kernel. Generated from the TypeBox schemas in runtime/contract; do not edit.',
    },
    security: [{ bearer: [] }],
    paths,
    components: {
      securitySchemes: {
        bearer: {
          type: 'http',
          scheme: 'bearer',
          description: `The local token from the runtime's connection file, which acts as the owner of this installation; or the service key, together with the \`${PRINCIPAL_HEADER}\` header naming the owner (base64url JSON of a Principal).`,
        },
      },
      schemas: Object.fromEntries(
        Object.entries(namedSchemas).map(([name, schema]) => [name, withRefs(plain(schema), name)]),
      ),
    },
  };
}

// ── TypeScript SDK ─────────────────────────────────────────────────────────

function comment(text: unknown, indent = ''): string {
  if (typeof text !== 'string' || !text) return '';
  return `${indent}/** ${text.replace(/\*\//g, '*\\/')} */\n`;
}

/** Prettier turns the quotes into the repository's style. */
function literal(value: unknown): string {
  return JSON.stringify(value);
}

function printType(schema: JsonSchema, self?: string): string {
  const name = nameOf(schema, self);
  if (name) return name;
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map(literal).join(' | ');
  if (Array.isArray(schema.anyOf)) {
    return (schema.anyOf as JsonSchema[]).map((item) => printType(item)).join(' | ');
  }
  switch (schema.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const item = printType(schema.items as JsonSchema);
      return /^[A-Za-z0-9_]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
    case 'object':
      return printObject(schema);
    case undefined:
      if (Object.keys(schema).every((key) => key === 'description')) return 'unknown';
  }
  throw new Error(`The SDK printer does not handle ${JSON.stringify(schema)}`);
}

function printObject(schema: JsonSchema): string {
  const properties = (schema.properties as Record<string, JsonSchema> | undefined) ?? {};
  const patterns = schema.patternProperties as Record<string, JsonSchema> | undefined;
  if (patterns) {
    const values = Object.values(patterns);
    if (Object.keys(properties).length || values.length !== 1) {
      throw new Error('The SDK printer handles a record only on its own');
    }
    return `Record<string, ${printType(values[0]!)}>`;
  }
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const lines = Object.entries(properties).map(
    ([key, value]) =>
      `${comment(value.description, '  ')}  ${key}${required.has(key) ? '' : '?'}: ${printType(value)};`,
  );
  return `{\n${lines.join('\n')}\n}`;
}

function inputType(operation: OperationDefinition): { type: string; optional: boolean } {
  const fields: string[] = [];
  let optional = true;
  for (const object of [operation.params, operation.query]) {
    if (!object) continue;
    const schema = plain(object);
    const required = new Set((schema.required as string[] | undefined) ?? []);
    for (const [key, value] of Object.entries(schema.properties as Record<string, JsonSchema>)) {
      const isRequired = object === operation.params || required.has(key);
      if (isRequired) optional = false;
      fields.push(
        `${comment(value.description, '  ')}  ${key}${isRequired ? '' : '?'}: ${printType(value)};`,
      );
    }
  }
  if (operation.command) {
    optional = false;
    fields.push(`${comment(plain(IdempotencyKey).description, '  ')}  idempotencyKey: string;`);
  }
  if (operation.body) {
    optional = false;
    fields.push(`  body: ${printType(plain(operation.body))};`);
  }
  if (operation.method === 'PUT' && !operation.body) fields.push('  body: BodyInit;');
  return { type: fields.length ? `{\n${fields.join('\n')}\n}` : 'Record<string, never>', optional };
}

/**
 * The client half of the SDK, kept as a real module so it is type-checked and
 * linted like any other. Its imports point at the generated file it is
 * appended to, and are dropped when it is.
 */
function sdkRuntime(): string {
  const source = readFileSync(new URL('./sdk-runtime.ts', import.meta.url), 'utf8');
  const marker = '// ── appended to the generated SDK from here ──\n';
  const at = source.indexOf(marker);
  if (at < 0) throw new Error('sdk-runtime.ts lost its marker line');
  return source.slice(at + marker.length);
}

export function buildSdk(): string {
  const parts: string[] = [
    '/**',
    ' * The OpenMAIC Runtime SDK. Generated by `pnpm gen:runtime-contract` from the',
    ' * TypeBox schemas in runtime/contract; do not edit.',
    ' */',
    '',
    `export const CONTRACT_VERSION = ${literal(CONTRACT_VERSION)};`,
    '',
    `export const IDEMPOTENCY_KEY_HEADER = ${literal(IDEMPOTENCY_KEY_HEADER)};`,
    `export const PRINCIPAL_HEADER = ${literal(PRINCIPAL_HEADER)};`,
    '',
  ];
  for (const [name, schema] of Object.entries(namedSchemas)) {
    const json = plain(schema);
    parts.push(`${comment(json.description)}export type ${name} = ${printType(json, name)};`, '');
  }

  const operationsInfo: string[] = [];
  const operationTypes: string[] = [];
  const methods: string[] = [];
  for (const [operationId, operation] of Object.entries(operations) as [
    string,
    OperationDefinition,
  ][]) {
    const query = operation.query ? Object.keys(plain(operation.query).properties as object) : [];
    const answer = operation.response.kind;
    operationsInfo.push(
      `  ${operationId}: { method: ${literal(operation.method)}, path: ${literal(operation.path)}, query: ${JSON.stringify(query)}, command: ${!!operation.command}, answer: ${literal(answer)}${operation.method === 'PUT' && operation.body ? ', json: true' : ''} },`,
    );
    const input = inputType(operation);
    const output =
      operation.response.kind === 'json' ? printType(plain(operation.response.schema)) : 'Response';
    const inputName = `${operationId[0]!.toUpperCase()}${operationId.slice(1)}Input`;
    operationTypes.push(`export type ${inputName} = ${input.type};`, '');
    const frames =
      operation.response.kind === 'sse'
        ? ` Each frame's data is a ${printType(plain(operation.response.frame))}.`
        : '';
    methods.push(
      `${comment(`${operation.method} ${operation.path}: ${operation.summary}.${frames}`, '  ')}  ${operationId}(input${input.optional ? '?' : ''}: ${inputName}, options?: RequestOptions): Promise<${output}>;`,
    );
  }
  parts.push(
    'export interface OperationInfo {',
    "  method: 'GET' | 'POST' | 'PUT';",
    '  path: string;',
    '  query: readonly string[];',
    '  command: boolean;',
    "  answer: 'json' | 'sse' | 'bytes';",
    '  /** A `PUT` whose body is JSON, not raw bytes. */',
    '  json?: true;',
    '}',
    '',
    'export const OPERATIONS = {',
    ...operationsInfo,
    '} as const satisfies Record<string, OperationInfo>;',
    '',
    'export type OperationId = keyof typeof OPERATIONS;',
    '',
    ...operationTypes,
    'export interface RuntimeClient {',
    ...methods,
    '}',
    sdkRuntime(),
  );
  return parts.join('\n');
}
