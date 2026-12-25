import { proxyFetch } from '@/lib/server/proxy-fetch';
import { resolveRenderServiceUrl } from '@/lib/server/render-service';
import type { Scene, Stage } from '@/lib/types/stage';
import { abortable } from './abortable';

// The render service allows 5 seconds for parsing, slot wait, and Chromium work.
// Leave time for the HTTP round trip and browser cleanup.
const CHECK_TIMEOUT_MS = 6_000;
const MAX_REPORTED_ERRORS = 4;
const MAX_REPORTED_REFERENCES = 5;
const MAX_REPORTED_CHARS = 180;

type InteractiveScene = Extract<Scene, { type: 'interactive' }>;
type StageContext = Pick<Stage, 'id' | 'name'>;
type RuntimeError = { message: string } & (
  | { phase: 'load' }
  | { phase: 'action'; actionIndex: number; actionType: string }
);

export type InteractiveRuntimeClient = (
  scene: InteractiveScene,
  stage: StageContext,
  signal: AbortSignal,
) => Promise<RuntimeError[]>;

class InteractiveRuntimeRejection extends Error {
  constructor(
    message: string,
    readonly rejectedReferences: string[] = [],
  ) {
    super(message);
  }
}

async function readRejection(response: Response): Promise<InteractiveRuntimeRejection> {
  const text = await response.text().catch(() => '');
  const fallback = 'The render service provided no rejection details.';
  try {
    const body = JSON.parse(text) as { error?: unknown; rejectedReferences?: unknown } | null;
    const message = typeof body?.error === 'string' ? body.error.trim() : '';
    const references = Array.isArray(body?.rejectedReferences)
      ? body.rejectedReferences.filter(
          (value): value is string => typeof value === 'string' && value.trim() !== '',
        )
      : [];
    return new InteractiveRuntimeRejection(message || fallback, references);
  } catch {
    return new InteractiveRuntimeRejection(text.trim() || fallback);
  }
}

function excerpt(message: string): string {
  return message.length > MAX_REPORTED_CHARS
    ? `${message.slice(0, MAX_REPORTED_CHARS - 3)}...`
    : message;
}

export function createInteractiveRuntimeClient(
  ownerId: string,
): InteractiveRuntimeClient | undefined {
  const service = resolveRenderServiceUrl();
  if ('error' in service) return undefined;

  return async (scene, stage, signal) => {
    signal.throwIfAborted();
    const response = await proxyFetch(`${service.url}/interactive-runtime-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-openmaic-client': ownerId },
      body: JSON.stringify({
        version: 1,
        scene,
        stage: { id: stage.id, name: stage.name },
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
      }),
      signal,
    });
    if (response.status === 422) throw await readRejection(response);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Runtime check returned HTTP ${response.status}`);
    }
    const body = (await response.json()) as { errors?: RuntimeError[] } | null;
    if (!Array.isArray(body?.errors)) throw new Error('Invalid runtime check response');
    return body.errors;
  };
}

/** Check a candidate before writing it. Persisting failures lets patch_stage repair them. */
export async function interactiveRuntimeFeedback(
  check: InteractiveRuntimeClient | undefined,
  scene: Scene,
  stage: StageContext,
  signal?: AbortSignal,
): Promise<string> {
  if (!check || scene.type !== 'interactive' || signal?.aborted) return '';
  const deadline = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const checkSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const errors = await abortable(check(scene, stage, checkSignal), checkSignal);
    checkSignal.throwIfAborted();
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const error of errors) {
      const message = error.message.replace(/\s+/g, ' ').trim();
      if (!message || seen.has(message)) continue;
      seen.add(message);
      const source =
        error.phase === 'load'
          ? 'load'
          : `actions[${error.actionIndex}] (${error.actionType.slice(0, 32)})`;
      lines.push(`- ${source} ${JSON.stringify(excerpt(message))}`);
      if (lines.length >= MAX_REPORTED_ERRORS) break;
    }
    if (lines.length === 0) return '';
    return `\nInteractive page runtime check found issues. Fix it with patch_stage, which checks again after the edit.\n${lines.join('\n')}`;
  } catch (error) {
    if (error instanceof InteractiveRuntimeRejection && !checkSignal.aborted) {
      const details = [
        error.message,
        ...error.rejectedReferences.slice(0, MAX_REPORTED_REFERENCES),
      ];
      const lines = details.map((line) => excerpt(`- ${line.replace(/\s+/g, ' ').trim()}`));
      return [
        '\nThe runtime check rejected this interactive page (HTTP 422).',
        ...lines,
        'Use patch_stage to fix the reported issue and run the check again.',
        'For disallowed resources, remove the references or switch to hosted libraries.',
      ].join('\n');
    }
    return '\nInteractive page runtime was not checked.';
  }
}
