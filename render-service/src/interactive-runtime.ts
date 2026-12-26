import { setTimeout } from 'node:timers/promises';
import type { Action } from '@openmaic/dsl';
import type { Frame, HTTPRequest, Page } from 'puppeteer-core';
import type { HostedInteractiveLibraries } from './hosted-interactive-libraries.js';

export const INTERACTIVE_RUNTIME_DEADLINE_MS = 5_000;
const OBSERVATION_MS = 75;
const MAX_ERRORS = 20;
const MAX_MESSAGE_CHARS = 240;

type WidgetMessage =
  | { type: 'SET_WIDGET_STATE'; state: Record<string, unknown>; content?: string }
  | {
      type: 'HIGHLIGHT_ELEMENT' | 'ANNOTATE_ELEMENT' | 'REVEAL_ELEMENT';
      target: string;
      content?: string;
    };

// Match lib/action/engine.ts and InteractiveIframeHost: only the widget fields
// go over postMessage, without the DSL action id or the narration action.
export function widgetMessage(action: Action): WidgetMessage | undefined {
  switch (action.type) {
    case 'widget_setState':
      return { type: 'SET_WIDGET_STATE', state: action.state, content: action.content };
    case 'widget_highlight':
      return { type: 'HIGHLIGHT_ELEMENT', target: action.target, content: action.content };
    case 'widget_annotation':
      return { type: 'ANNOTATE_ELEMENT', target: action.target, content: action.content };
    case 'widget_reveal':
      return { type: 'REVEAL_ELEMENT', target: action.target, content: action.content };
  }
}

type RuntimeErrorSource =
  | { phase: 'load' }
  | { phase: 'action'; actionIndex: number; actionType: WidgetMessage['type'] };

export type InteractiveRuntimeError = RuntimeErrorSource & { message: string };

export function collectInteractiveRuntimeErrors(
  page: Page,
  libraries?: HostedInteractiveLibraries,
) {
  const errors: InteractiveRuntimeError[] = [];
  const seen = new Set<string>();
  let source: RuntimeErrorSource = { phase: 'load' };
  // Chromium emits pageerror for uncaught exceptions and unhandled rejections,
  // including primitive reasons. Hosted resource failures arrive separately.
  const onError = (error: unknown) => {
    if (errors.length >= MAX_ERRORS) return;
    const description = error instanceof Error ? error.toString() : String(error);
    // Keep this filter aligned with the iframe error shim in lib/utils/iframe.ts.
    if (
      /ResizeObserver loop (completed with undelivered notifications|limit exceeded)/.test(
        description,
      )
    )
      return;
    const message = (description.replace(/\s+/g, ' ').trim() || 'Uncaught JavaScript error').slice(
      0,
      MAX_MESSAGE_CHARS,
    );
    const key = `${source.phase === 'load' ? 'load' : source.actionIndex}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ ...source, message });
  };
  const onRequestFailed = (request: HTTPRequest) => {
    const asset = libraries?.match(request.url());
    if (asset) onError(`Failed to load interactive library: ${asset.library}/${asset.file}`);
  };
  page.on('pageerror', onError);
  if (libraries) page.on('requestfailed', onRequestFailed);

  return {
    errors,
    beginAction(actionIndex: number, actionType: WidgetMessage['type']) {
      source = { phase: 'action', actionIndex, actionType };
    },
    dispose() {
      page.off('pageerror', onError);
      if (libraries) page.off('requestfailed', onRequestFailed);
    },
  };
}

async function observeFrame(frame: Frame, initial = false): Promise<string | undefined> {
  // Inspect initial state during the existing load check, before teacher actions
  // can mask missing initialization. Never send the observation to the agent.
  await setTimeout(OBSERVATION_MS);
  const result = await frame.evaluate(async (checkPublication) => {
    if (location.href !== 'about:srcdoc') return 'navigated';
    if (!checkPublication) return;
    if (typeof Reflect.get(window, 'publishState') !== 'function') {
      return 'The platform publisher is missing. Call publishState directly in an inline script without redefining it.';
    }
    // Only an absent publication gets a short grace period for async setup.
    if (
      !document
        .querySelector('#experiment script[type="application/json"][data-maic-observation]')
        ?.textContent?.trim()
    ) {
      await new Promise((resolve) => window.setTimeout(resolve, 300));
    }
    const roots = document.querySelectorAll('#experiment');
    if (roots.length !== 1) return 'Wrap the activity in one element with id="experiment".';
    const nodes = roots[0]!.querySelectorAll(
      'script[type="application/json"][data-maic-observation]',
    );
    if (nodes.length !== 1 || !nodes[0]?.textContent?.trim()) {
      return 'Load the publisher before activity scripts. Call publishState({summary, state}) once #experiment is ready, before student or teacher actions.';
    }
    try {
      JSON.parse(nodes[0].textContent);
    } catch {
      return 'Publish valid JSON with publishState on initial render.';
    }
  }, initial);
  if (result === 'navigated')
    throw new Error('Interactive iframe navigated away during the runtime check');
  return result;
}

export async function replayInteractiveActions(
  page: Page,
  frame: Frame,
  actions: readonly Action[],
  collector: ReturnType<typeof collectInteractiveRuntimeErrors>,
  checkPublication: boolean,
): Promise<void> {
  const issue = await observeFrame(frame, checkPublication);
  if (issue && collector.errors.length < MAX_ERRORS)
    collector.errors.push({ phase: 'load', message: issue });
  for (const [index, action] of actions.entries()) {
    const message = widgetMessage(action);
    if (!message) continue;
    collector.beginAction(index, message.type);
    await page.evaluate((data) => {
      const target = document.querySelector('iframe')?.contentWindow;
      if (!target) throw new Error('Interactive iframe is missing during action replay');
      target.postMessage({ ...data, content: data.content }, '*');
    }, message);
    await observeFrame(frame);
  }
}
