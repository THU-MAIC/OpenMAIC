import fs from 'node:fs';
import path from 'node:path';

import {
  formatOutlineAspectRatios,
  loadSnippet as loadPackageSnippet,
  type SnippetId as GenerationSnippetId,
} from '@openmaic/generation';

import { createLogger } from '@/lib/logger';
import type { LoadedPrompt, PromptId, PromptVariableDefaults, SnippetId } from './types';

const log = createLogger('PromptLoader');

const SNIPPET_DIRECTIVE_PATTERN = /\{\{snippet:(\w[\w-]*)\}\}/g;
const CONDITIONAL_BLOCK_PATTERN = /\{\{#if (\w+)\}\}([\s\S]*?)\{\{\/if\}\}/g;
const VARIABLE_PLACEHOLDER_PATTERN = /\{\{(\w+)\}\}/g;

const DEFAULT_VARIABLES_BY_PROMPT: PromptVariableDefaults = {
  'interactive-outlines': {
    videoAspectRatios: formatOutlineAspectRatios(),
  },
};

function resolvePromptsRoot(): string {
  return path.join(process.cwd(), 'lib', 'prompts');
}

function readTrimmedFile(filePath: string): string {
  return fs.readFileSync(filePath, 'utf-8').trim();
}

function mergeDefaultVariables(
  promptId: PromptId,
  provided: Record<string, unknown>,
): Record<string, unknown> {
  const defaults = DEFAULT_VARIABLES_BY_PROMPT[promptId];
  if (!defaults) {
    return provided;
  }

  const merged: Record<string, unknown> = { ...provided };
  for (const [key, fallbackValue] of Object.entries(defaults)) {
    if (merged[key] === undefined) {
      merged[key] = fallbackValue;
    }
  }
  return merged;
}

/**
 * Load a reusable markdown snippet by ID, checking local app snippets first and
 * falling back to shared generation-package snippets.
 */
export function loadSnippet(snippetId: SnippetId): string {
  const localPath = path.join(resolvePromptsRoot(), 'snippets', `${snippetId}.md`);
  try {
    return readTrimmedFile(localPath);
  } catch {
    return loadPackageSnippet(snippetId as GenerationSnippetId);
  }
}

/**
 * Expand `{{snippet:name}}` directives in a prompt template.
 */
export function processSnippets(template: string): string {
  return template.replace(SNIPPET_DIRECTIVE_PATTERN, (_match, snippetName: string) =>
    loadSnippet(snippetName as SnippetId),
  );
}

/**
 * Evaluate non-nested `{{#if flag}}...{{/if}}` blocks against a condition map.
 */
export function processConditionalBlocks(
  template: string,
  conditions: Record<string, unknown>,
): string {
  return template.replace(CONDITIONAL_BLOCK_PATTERN, (_match, flagName: string, body: string) =>
    conditions[flagName] ? body : '',
  );
}

/**
 * Substitute `{{variable}}` placeholders. Unmatched or undefined keys are left
 * intact; object values are formatted as indented JSON.
 */
export function interpolateVariables(template: string, variables: Record<string, unknown>): string {
  return template.replace(VARIABLE_PLACEHOLDER_PATTERN, (placeholder, key: string) => {
    const value = variables[key];
    if (value === undefined) {
      return placeholder;
    }
    if (typeof value === 'object') {
      return JSON.stringify(value, null, 2);
    }
    return String(value);
  });
}

/**
 * Load a prompt directory (`system.md` required, `user.md` optional) and expand
 * embedded snippet includes. Returns `null` when the prompt cannot be loaded.
 */
export function loadPrompt(promptId: PromptId): LoadedPrompt | null {
  const templateDir = path.join(resolvePromptsRoot(), 'templates', promptId);

  try {
    const systemPrompt = processSnippets(readTrimmedFile(path.join(templateDir, 'system.md')));

    let userPromptTemplate = '';
    try {
      userPromptTemplate = processSnippets(readTrimmedFile(path.join(templateDir, 'user.md')));
    } catch {
      // Optional user template.
    }

    return {
      id: promptId,
      systemPrompt,
      userPromptTemplate,
    };
  } catch (error) {
    log.error(`Failed to load prompt ${promptId}:`, error);
    return null;
  }
}

/**
 * Render a prompt template by applying snippet includes, default variables,
 * conditional blocks, and variable interpolation in order.
 */
export function buildPrompt(
  promptId: PromptId,
  variables: Record<string, unknown>,
): { system: string; user: string } | null {
  const loaded = loadPrompt(promptId);
  if (!loaded) {
    return null;
  }

  const context = mergeDefaultVariables(promptId, variables);
  const render = (source: string) =>
    interpolateVariables(processConditionalBlocks(source, context), context);

  return {
    system: render(loaded.systemPrompt),
    user: render(loaded.userPromptTemplate),
  };
}
