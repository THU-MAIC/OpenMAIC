import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

/** `\$` stays a dollar sign; `$NAME`, `${NAME}` and `${NAME:-default}` name another setting. */
const REFERENCE = /\\\$|\$(?:\{([A-Za-z_]\w*)(?::?-((?:[^{}\\]|\\.)*))?\}|([A-Za-z_]\w*))/g;

/**
 * The environment with the settings files, the same for the website's build, its development
 * server and the Runtime. What the environment sets wins, then the first file that has it.
 * Leaves `process.env` as it is.
 * @param {string} root
 * @param {boolean} dev
 * @param {(...message: unknown[]) => void} [onError]
 * @returns {NodeJS.ProcessEnv}
 */
export function loadSettings(root, dev, onError = console.error) {
  const mode = dev ? 'development' : 'production';
  /** @type {Record<string, string | undefined>} */
  const files = {};
  for (const name of [`.env.${mode}.local`, '.env.local', `.env.${mode}`, '.env']) {
    try {
      const values = parseEnv(readFileSync(join(root, name), 'utf8'));
      for (const [key, value] of Object.entries(values)) files[key] ??= value;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') continue;
      onError(`Cannot read ${name}:`, error);
    }
  }

  /** @type {Record<string, string>} */
  const expanded = {};
  /**
   * @param {string} text
   * @param {readonly string[]} within the settings being expanded, which cannot name themselves
   * @returns {string}
   */
  const expand = (text, within) =>
    text.replace(REFERENCE, (match, braced, fallback, bare) => {
      if (match === '\\$') return '$';
      return valueOf(braced ?? bare, within) || expand(fallback ?? '', within);
    });
  /**
   * @param {string} name
   * @param {readonly string[]} within
   * @returns {string}
   */
  const valueOf = (name, within) => {
    if (process.env[name] !== undefined) return process.env[name];
    const text = files[name];
    if (text === undefined || within.includes(name)) return '';
    return (expanded[name] ??= expand(text, [...within, name]));
  };
  for (const name of Object.keys(files)) valueOf(name, []);
  return { ...expanded, ...process.env, NODE_ENV: mode };
}
