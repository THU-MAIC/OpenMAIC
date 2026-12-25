/**
 * What TypeBox leaves to its caller when a value comes from outside: a copy
 * that holds only the schema's fields, and one readable sentence per problem.
 *
 * `Value.Clean` and `Value.Decode` are not used: they change their input,
 * convert values and handle `__proto__` in their own way. `Value.Errors` stops
 * after eight errors and reports a missing field on its parent. The checks run
 * without TypeBox's compiler, so this module is safe under a content security
 * policy that forbids evaluating strings.
 */
import {
  Type,
  type StaticDecode,
  type TArray,
  type TInteger,
  type TNumber,
  type TProperties,
  type TRecord,
  type TSchema,
  type TString,
} from 'typebox';
import { Check, Errors } from 'typebox/value';

export interface SchemaIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export type SchemaResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly SchemaIssue[] };

/**
 * Checks `value` and answers a copy without the fields the schema does not
 * name, its `Type.Decode` callbacks applied; or every problem, in the order of
 * the schema's fields.
 */
export function parseSchema<T extends TSchema>(
  schema: T,
  value: unknown,
): SchemaResult<StaticDecode<T>> {
  return Check(schema, value)
    ? { success: true, data: copyKnown(schema, value) as StaticDecode<T> }
    : { success: false, issues: problemsOf(schema, value, []) };
}

/** `parseSchema` for a value that must fit: throws with every problem. */
export function parseSchemaOrThrow<T extends TSchema>(schema: T, value: unknown): StaticDecode<T> {
  const result = parseSchema(schema, value);
  if (!result.success) throw new Error(result.issues.map(describeIssue).join('\n'));
  return result.data;
}

/** An issue as one line: its path, if it has one, and its sentence. */
export function describeIssue({ path, message }: SchemaIssue): string {
  return path.length ? `${path.join('.')}: ${message}` : message;
}

// ---------------------------------------------------------------------------
// Schemas whose rules TypeBox's keywords do not express
// ---------------------------------------------------------------------------

interface Bounds {
  /** Exclusive minimum. */
  readonly above?: number;
  readonly min?: number;
  readonly max?: number;
}

type Unit = readonly [subject: string, after: string];

function within<T extends TSchema>(
  schema: T,
  { above, min, max }: Bounds,
  /** `string to have`, for example, and what follows the limit. */
  unit: (value: unknown) => Unit,
  size: (value: unknown) => number,
): T {
  let result: TSchema = schema;
  const add = (check: (size: number) => boolean, side: string, limit: string) => {
    const refine = (value: unknown) => check(size(value));
    if (unit === lengthUnit) lengthChecks.add(refine);
    result = Type.Refine(result, refine, (value: unknown) => {
      const [subject, after] = unit(value);
      return `Too ${side}: expected ${subject} ${limit}${after}`;
    });
  };
  if (above !== undefined) add((actual) => actual > above, 'small', `>${above}`);
  if (min !== undefined) add((actual) => actual >= min, 'small', `>=${min}`);
  if (max !== undefined) add((actual) => actual <= max, 'big', `<=${max}`);
  return result as T;
}

/** Limits on a length. They also describe an array in place of a string, and the reverse. */
const lengthChecks = new WeakSet<(value: unknown) => boolean>();

function lengthUnit(value: unknown): Unit {
  return Array.isArray(value) ? ['array to have', ' items'] : ['string to have', ' characters'];
}

function numberUnit(): Unit {
  return ['number to be', ''];
}

function hasLength(value: unknown): value is string | unknown[] {
  return typeof value === 'string' || Array.isArray(value);
}

/**
 * A string of limited length, counted in UTF-16 units like `String.length`
 * (TypeBox's `maxLength` counts graphemes). With `trim`, white space around it
 * neither counts nor stays.
 */
export function text({ trim = false, ...bounds }: Bounds & { readonly trim?: boolean }): TString {
  const read = (value: unknown) =>
    trim && typeof value === 'string' ? value.trim() : (value as string);
  const schema = within(Type.String(), bounds, lengthUnit, (value) => read(value).length);
  return trim ? Type.Decode(schema, read) : schema;
}

export function number(bounds: Bounds): TNumber {
  return within(Type.Number(), bounds, numberUnit, (value) => value as number);
}

/** A whole number JavaScript represents exactly (TypeBox's `Integer` takes 1e300). */
export function integer(bounds: Bounds = {}): TInteger {
  const safe = Type.Refine(
    Type.Integer(),
    (value: number) => Number.isSafeInteger(value),
    (value) =>
      value > 0
        ? `Too big: expected int to be <=${Number.MAX_SAFE_INTEGER}`
        : `Too small: expected int to be >=${Number.MIN_SAFE_INTEGER}`,
  );
  return within(safe, bounds, numberUnit, (value) => value as number);
}

export function list<T extends TSchema>(items: T, bounds: Bounds): TArray<T> {
  return within(Type.Array(items), bounds, lengthUnit, (value) => (value as unknown[]).length);
}

/**
 * A map with free keys. `Type.Record(Type.String(), …)` does not look at a key
 * with a line break, and would keep `__proto__`; here every key is checked,
 * and `__proto__` is dropped unread.
 */
export function record<T extends TSchema>(
  values: T,
  validKey: (key: string) => boolean = () => true,
): TRecord<string, T> {
  const schema = Type.Record(Type.String({ pattern: '^(?!__proto__$)[^]*$' }), values, {
    propertyNames: Type.Refine(Type.String(), (key) => key === '__proto__' || validKey(key)),
  });
  const plain: TSchema = Type.Refine(schema as TSchema, isPlainObject, (value) =>
    unexpected('record', value),
  );
  return plain as TRecord<string, T>;
}

const fieldChecks = new WeakMap<
  (value: unknown) => boolean,
  (value: unknown) => readonly SchemaIssue[]
>();

/**
 * Adds a check across fields that names the field of each problem. `find` gets
 * what `parseSchema` would answer, and runs only on a value without any other
 * problem.
 */
export function withFieldIssues<T extends TSchema>(
  schema: T,
  find: (value: StaticDecode<T>) => readonly SchemaIssue[],
): T {
  const issues = (value: unknown) => find(copyKnown(schema, value) as StaticDecode<T>);
  const check = (value: unknown) => issues(value).length === 0;
  fieldChecks.set(check, issues);
  const result: TSchema = Type.Refine(schema as TSchema, check, () => 'Invalid input');
  return result as T;
}

// ---------------------------------------------------------------------------
// The copy of a checked value
// ---------------------------------------------------------------------------

/** Objects, records, arrays, unions and cyclic types are copied; other values are kept as they are. */
function copyKnown(schema: TSchema, value: unknown, defs: TProperties = {}): unknown {
  const copy = copyShape(schema, value, defs);
  return Type.IsCodec(schema) ? schema['~codec'].decode(copy) : copy;
}

function copyShape(schema: TSchema, value: unknown, defs: TProperties): unknown {
  if (Type.IsCyclic(schema)) return copyKnown(schema.$defs[schema.$ref], value, schema.$defs);
  if (Type.IsRef(schema)) return copyKnown(defs[schema.$ref], value, defs);
  if (Type.IsUnion(schema)) {
    const variant = schema.anyOf.find((candidate) => Check(defs, candidate, value));
    return variant ? copyKnown(variant, value, defs) : value;
  }
  if (Type.IsArray(schema)) {
    return (value as unknown[]).map((item) => copyKnown(schema.items, item, defs));
  }
  if (Type.IsRecord(schema)) {
    const values = Type.RecordValue(schema);
    return Object.fromEntries(
      Object.entries(value as object)
        .filter(([key]) => key !== '__proto__')
        .map(([key, item]) => [key, copyKnown(values, item, defs)]),
    );
  }
  if (Type.IsObject(schema)) {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(schema.properties)
        .filter(([key]) => key in source)
        .map(([key, property]) => [
          key,
          source[key] === undefined ? undefined : copyKnown(property, source[key], defs),
        ]),
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// The sentences for a refused value
// ---------------------------------------------------------------------------

interface Problem extends SchemaIssue {
  /** The value has another shape, so only the checks on its length still run. */
  readonly shape?: true;
}

function problemsOf(schema: TSchema, value: unknown, path: SchemaIssue['path']): Problem[] {
  const problems = shapeProblems(schema, value, path);
  if (!Type.IsRefine(schema)) return problems;
  for (const { check, error } of schema['~refine']) {
    const applies = lengthChecks.has(check)
      ? hasLength(value)
      : !problems.some(({ shape }) => shape);
    if (!applies) continue;
    const find = fieldChecks.get(check);
    if (find) {
      if (problems.length) continue;
      for (const issue of find(value)) {
        problems.push({ path: [...path, ...issue.path], message: issue.message });
      }
    } else if (!check(value)) {
      problems.push({ path, message: error(value) });
    }
  }
  return problems;
}

function shapeProblems(schema: TSchema, value: unknown, path: SchemaIssue['path']): Problem[] {
  if (Type.IsUnion(schema)) {
    const variants = schema.anyOf.map((variant) => problemsOf(variant, value, path));
    if (variants.some((problems) => !problems.length)) return [];
    // The one variant of the right shape says what is wrong inside it.
    const fitting = variants.filter((problems) => !problems.some(({ shape }) => shape));
    return fitting.length === 1 ? fitting[0] : [{ path, message: 'Invalid input', shape: true }];
  }
  if (Type.IsArray(schema) && Array.isArray(value)) {
    const problems = value.flatMap((item, i) => problemsOf(schema.items, item, [...path, i]));
    if (problems.length) return problems;
  }
  if (Type.IsRecord(schema) && isMap(value)) {
    const values = Type.RecordValue(schema);
    const { propertyNames } = schema as { propertyNames?: TSchema };
    return Object.entries(value)
      .filter(([key]) => key !== '__proto__')
      .flatMap(([key, item]) =>
        propertyNames && !Check(propertyNames, key)
          ? [{ path: [...path, key], message: 'Invalid key in record', shape: true as const }]
          : problemsOf(values, item, [...path, key]),
      );
  }
  if (Type.IsObject(schema) && isMap(value)) {
    const problems = Object.entries(schema.properties).flatMap(([key, property]) =>
      value[key] === undefined && Type.IsOptional(property)
        ? []
        : problemsOf(property, value[key], [...path, key]),
    );
    const unknown =
      (schema as { additionalProperties?: unknown }).additionalProperties === false
        ? Object.keys(value).filter((key) => !Object.hasOwn(schema.properties, key))
        : [];
    if (unknown.length) {
      const keys = `key${unknown.length > 1 ? 's' : ''}`;
      const message = `Unrecognized ${keys}: ${unknown.map(quoted).join(', ')}`;
      problems.push({ path, message, shape: true });
    }
    return problems;
  }
  // A refinement is not a matter of shape: `problemsOf` reports it.
  const error = Errors(schema, value).find(({ keyword }) => keyword !== '~refine');
  if (!error) return [];
  const known = ['type', 'enum', 'const'].includes(error.keyword);
  return [{ path, message: known ? shapeSentence(schema, value) : error.message, shape: true }];
}

function shapeSentence(schema: TSchema, value: unknown): string {
  if (Type.IsEnum(schema)) {
    return `Invalid option: expected one of ${schema.enum.map(quoted).join('|')}`;
  }
  if (Type.IsLiteral(schema)) return `Invalid input: expected ${quoted(schema.const)}`;
  if (Type.IsRecord(schema)) return unexpected('record', value);
  const { type } = schema as { type: string };
  if (type !== 'integer') return unexpected(type, value);
  return unexpected(Number.isFinite(value) ? 'int' : 'number', value);
}

function unexpected(expected: string, value: unknown): string {
  return `Invalid input: expected ${expected}, received ${typeName(value)}`;
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isNaN(value)) return 'NaN';
  if (typeof value !== 'object' || isPlainObject(value)) return typeof value;
  return value.constructor?.name ?? 'object';
}

function quoted(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : String(value);
}

function isMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}
