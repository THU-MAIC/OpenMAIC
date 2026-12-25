/**
 * The attributes a host hook attaches to what it admits (a course, a
 * generation run): small string key/value pairs core stores as they are and
 * hands back to the host.
 */

/** Attributes larger than this, as JSON, are refused (a fault of the host). */
export const MAX_HOST_ATTRIBUTES_BYTES = 8 * 1024;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** A copy of the attributes `hook` answered; none answered is an empty object. */
export function validHostAttributes(value: unknown, hook: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isPlainObject(value) || Object.values(value).some((entry) => typeof entry !== 'string')) {
    throw new Error(`${hook} answered attributes that are not a { [key]: string } object`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes > MAX_HOST_ATTRIBUTES_BYTES) {
    throw new Error(
      `${hook} answered ${bytes} bytes of attributes; at most ${MAX_HOST_ATTRIBUTES_BYTES} are kept`,
    );
  }
  return { ...(value as Record<string, string>) };
}
