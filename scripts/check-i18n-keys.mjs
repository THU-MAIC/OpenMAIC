import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { workbenchEn, workbenchResourceFor, workbenchZh } from '../lib/i18n/workbench.ts';
import { ERROR_CODES } from '../runtime/contract/schema/error-codes.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_LOCALES_DIR = path.join(REPO_ROOT, 'lib', 'i18n', 'locales');
const WORKBENCH_LOCALES_DIR = path.join(REPO_ROOT, 'lib', 'i18n', 'workbench-locales');
const PRIMARY_SOURCE_FILE = 'en-US.json';

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively flatten a nested locale dictionary into dot-separated leaf paths.
 * Rejects arrays, empty objects, and non-string leaf values.
 */
function flattenLocaleTree(node, label, prefix = '', entries = new Map()) {
  if (Array.isArray(node)) {
    throw new Error(`${label}: unexpected array at "${prefix || '<root>'}"`);
  }

  if (isRecord(node)) {
    const keys = Object.keys(node);
    if (keys.length === 0) {
      throw new Error(`${label}: empty object at "${prefix || '<root>'}"`);
    }
    for (const key of keys) {
      const next = prefix ? `${prefix}.${key}` : key;
      flattenLocaleTree(node[key], label, next, entries);
    }
    return entries;
  }

  if (!prefix) {
    throw new Error(`${label}: root value must be a JSON object`);
  }
  if (node !== null && typeof node !== 'string') {
    throw new Error(`${label}: leaf at "${prefix}" must be a string or null, got ${typeof node}`);
  }

  entries.set(prefix, node);
  return entries;
}

function loadLocaleJson(filePath) {
  const label = path.relative(REPO_ROOT, filePath);
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!isRecord(parsed)) {
    throw new Error(`${label}: root value must be a JSON object`);
  }
  return flattenLocaleTree(parsed, label);
}

/**
 * Extract sorted interpolation tokens for both i18next (`{{var}}`) and
 * single-brace (`{var}`) placeholders.
 */
function extractPlaceholders(text) {
  const tokens = [];
  let cursor = text;

  for (const match of text.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
    tokens.push(`{{${match[1]}}}`);
  }
  cursor = cursor.replace(/\{\{[^{}]*\}\}/g, '');

  for (const match of cursor.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)) {
    tokens.push(`{${match[1]}}`);
  }

  return tokens.sort();
}

function sameTokenList(left, right) {
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

function compareEntries(sourceMap, targetMap, { requireComplete = true } = {}) {
  const missing = [];
  const extra = [];
  const empty = [];
  const placeholderMismatches = [];

  for (const [key, sourceValue] of sourceMap) {
    if (!targetMap.has(key)) {
      if (requireComplete) missing.push(key);
      continue;
    }

    const targetValue = targetMap.get(key);
    if (sourceValue === null) {
      if (targetValue !== null) {
        empty.push(`${key} (expected null, got string)`);
      }
      continue;
    }
    if (targetValue === null) {
      empty.push(`${key} (unexpected null)`);
      continue;
    }
    if (sourceValue.trim() !== '' && targetValue.trim() === '') {
      empty.push(key);
    }

    const expectedTokens = extractPlaceholders(sourceValue);
    const actualTokens = extractPlaceholders(targetValue);
    if (!sameTokenList(expectedTokens, actualTokens)) {
      placeholderMismatches.push(
        `${key} (expected [${expectedTokens.join(', ')}], got [${actualTokens.join(', ')}])`,
      );
    }
  }

  for (const key of targetMap.keys()) {
    if (!sourceMap.has(key)) {
      extra.push(key);
    }
  }

  return {
    missing: missing.sort(),
    extra: extra.sort(),
    empty: empty.sort(),
    placeholderMismatches: placeholderMismatches.sort(),
  };
}

function hasIssues(diff) {
  return (
    diff.missing.length > 0 ||
    diff.extra.length > 0 ||
    diff.empty.length > 0 ||
    diff.placeholderMismatches.length > 0
  );
}

function validateMainLocales(issues) {
  const files = readdirSync(MAIN_LOCALES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();

  if (!files.includes(PRIMARY_SOURCE_FILE)) {
    throw new Error(`Missing primary source locale: ${PRIMARY_SOURCE_FILE}`);
  }

  const sourceMap = loadLocaleJson(path.join(MAIN_LOCALES_DIR, PRIMARY_SOURCE_FILE));

  // Verify errors.* keys align 1:1 with error codes marked as having user-facing copy.
  const expectedErrorKeys = new Set(
    Object.entries(ERROR_CODES)
      .filter(([, mode]) => mode === 'copy')
      .map(([code]) => `errors.${code}`),
  );
  const actualErrorKeys = [...sourceMap.keys()].filter((key) => key.startsWith('errors.'));
  const missingErrorCopy = [...expectedErrorKeys].filter((key) => !sourceMap.has(key)).sort();
  const unknownErrorCopy = actualErrorKeys.filter((key) => !expectedErrorKeys.has(key)).sort();
  if (missingErrorCopy.length > 0 || unknownErrorCopy.length > 0) {
    issues.push({
      target: `lib/i18n/locales/${PRIMARY_SOURCE_FILE} (vs runtime/contract/schema/error-codes.ts)`,
      missing: missingErrorCopy,
      extra: unknownErrorCopy,
      empty: [],
      placeholderMismatches: [],
    });
  }

  for (const file of files) {
    if (file === PRIMARY_SOURCE_FILE) continue;
    const targetMap = loadLocaleJson(path.join(MAIN_LOCALES_DIR, file));
    const diff = compareEntries(sourceMap, targetMap, { requireComplete: true });
    if (hasIssues(diff)) {
      issues.push({ target: `lib/i18n/locales/${file}`, ...diff });
    }
  }

  return files.length;
}

function validateWorkbenchLocales(issues) {
  const enMap = flattenLocaleTree(workbenchEn, 'lib/i18n/workbench.ts (workbenchEn)');
  const zhMap = flattenLocaleTree(workbenchZh, 'lib/i18n/workbench.ts (workbenchZh)');

  const emptySourceKeys = [...enMap.entries()]
    .filter(([, value]) => value.trim() === '')
    .map(([key]) => key)
    .sort();
  if (emptySourceKeys.length > 0) {
    issues.push({
      target: 'lib/i18n/workbench.ts (workbenchEn)',
      missing: [],
      extra: [],
      empty: emptySourceKeys,
      placeholderMismatches: [],
    });
  }

  const zhDiff = compareEntries(enMap, zhMap, { requireComplete: true });
  if (hasIssues(zhDiff)) {
    issues.push({ target: 'lib/i18n/workbench.ts (workbenchZh)', ...zhDiff });
  }

  const overlayFiles = readdirSync(WORKBENCH_LOCALES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();
  const baseToolKeys = [...enMap.keys()].filter((key) => key.startsWith('tool.'));

  for (const file of overlayFiles) {
    const localeCode = file.slice(0, -'.json'.length);
    const overlayMap = loadLocaleJson(path.join(WORKBENCH_LOCALES_DIR, file));
    const overlayDiff = compareEntries(enMap, overlayMap, { requireComplete: false });

    for (const toolKey of baseToolKeys) {
      if (!overlayMap.has(toolKey)) {
        overlayDiff.missing.push(toolKey);
      }
    }
    overlayDiff.missing.sort();

    if (hasIssues(overlayDiff)) {
      issues.push({ target: `lib/i18n/workbench-locales/${file}`, ...overlayDiff });
    }

    const mergedMap = flattenLocaleTree(
      workbenchResourceFor(localeCode),
      `workbenchResourceFor(${localeCode})`,
    );
    const mergedDiff = compareEntries(enMap, mergedMap, { requireComplete: true });
    if (hasIssues(mergedDiff)) {
      issues.push({ target: `workbench merged (${localeCode})`, ...mergedDiff });
    }
  }

  return overlayFiles.length + 2;
}

function reportFailure(issues) {
  console.error('i18n validation failed:');
  for (const issue of issues) {
    console.error(`\n- ${issue.target}`);
    if (issue.missing.length > 0) {
      console.error(`  Missing keys (${issue.missing.length}):`);
      for (const key of issue.missing) console.error(`    - ${key}`);
    }
    if (issue.extra.length > 0) {
      console.error(`  Extra keys (${issue.extra.length}):`);
      for (const key of issue.extra) console.error(`    - ${key}`);
    }
    if (issue.empty.length > 0) {
      console.error(`  Empty values (${issue.empty.length}):`);
      for (const key of issue.empty) console.error(`    - ${key}`);
    }
    if (issue.placeholderMismatches.length > 0) {
      console.error(`  Placeholder mismatches (${issue.placeholderMismatches.length}):`);
      for (const item of issue.placeholderMismatches) console.error(`    - ${item}`);
    }
  }
}

function main() {
  const issues = [];
  const mainCount = validateMainLocales(issues);
  const workbenchCount = validateWorkbenchLocales(issues);

  if (issues.length > 0) {
    reportFailure(issues);
    process.exit(1);
  }

  console.log(
    `i18n validation passed (${mainCount} main locales, ${workbenchCount} workbench locales).`,
  );
}

main();
