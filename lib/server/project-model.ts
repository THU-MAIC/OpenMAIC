import 'server-only';

import { SandboxError } from '@/lib/sandbox/errors';
import { assertServer, unknownKey, unknownKeyMessage } from './host-hook-registration';
import { abortable } from './agent-runtime/abortable';

export interface ProjectModelContext {
  readonly studyId: string;
  readonly environmentId: string;
  readonly ownerId: string;
  readonly stageId: string;
}

type ProjectModelAccess = 'available' | 'sign-in-required' | 'unavailable';

export interface ProjectModelProvider {
  baseUrl(): string;
  /** Synchronous preflight only. issue and verify still enforce access at launch. */
  access?(ownerId: string): ProjectModelAccess;
  /** Return a nonblank OPENAI_API_KEY and any additional sandbox variables. */
  issue(context: ProjectModelContext): Promise<Record<string, string>>;
  verify(context: ProjectModelContext): Promise<void>;
}

// Instrumentation and route bundles must see the same registration.
const key = Symbol.for('openmaic.project-model.provider');
const state = globalThis as typeof globalThis & { [key]?: ProjectModelProvider | null };

export function configureProjectModelProvider(provider: ProjectModelProvider): void {
  assertServer('configureProjectModelProvider');
  if (state[key] !== undefined)
    throw new Error('Project model provider already configured or in use.');
  const methods = ['baseUrl', 'access', 'issue', 'verify'];
  const unknown = unknownKey(provider, methods);
  if (unknown !== undefined) throw new Error(unknownKeyMessage(unknown, methods, 'hook'));
  state[key] = Object.freeze({
    baseUrl: provider.baseUrl.bind(provider),
    access: provider.access?.bind(provider),
    issue: provider.issue.bind(provider),
    verify: provider.verify.bind(provider),
  });
}

export function getProjectModelProvider() {
  return (state[key] ??= null);
}

export function projectModelAccess(ownerId: string): ProjectModelAccess {
  const provider = getProjectModelProvider();
  if (!provider)
    return process.env.OPENMAIC_PROJECT_MODEL_TEMPLATE?.trim() ? 'available' : 'unavailable';
  if (!provider.access) return 'available';
  try {
    return provider.access(ownerId);
  } catch {
    // A failed preflight must not expose host errors or suggest signing in.
    return 'unavailable';
  }
}

export function resetProjectModelProviderForTests() {
  delete state[key];
}

function unavailable() {
  return new SandboxError(
    'SANDBOX_UNAVAILABLE',
    503,
    'Project model unavailable. Retry preparation.',
  );
}

export function projectModelEndpoint(provider: ProjectModelProvider) {
  try {
    const raw = provider.baseUrl();
    const url = new URL(raw);
    if (
      !/^https:\/\/[^/@]+(\/|$)/i.test(raw) ||
      /[\\*?#\s]|%2a/i.test(raw) ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !/^[a-z0-9.-]+$/.test(url.hostname) ||
      !/\/v1\/*$/.test(url.pathname)
    )
      throw unavailable();
    return { baseUrl: raw, hostname: url.hostname };
  } catch {
    throw unavailable();
  }
}

export async function callProjectModel<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await abortable(call(), AbortSignal.timeout(10_000));
  } catch (error) {
    // Only an explicit, public refusal may cross the Runtime boundary.
    if (error instanceof SandboxError) throw error;
    throw unavailable();
  }
}

export async function issueProjectModel(
  provider: ProjectModelProvider,
  context: ProjectModelContext,
) {
  const endpoint = projectModelEndpoint(provider);
  const values = await callProjectModel(() => provider.issue(context));
  try {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw unavailable();
    const entries = Object.entries(values);
    if (
      entries.some(
        ([name, value]) =>
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
          typeof value !== 'string' ||
          value.includes('\0'),
      )
    )
      throw unavailable();
    const envs = Object.fromEntries(entries);
    if (
      !envs.OPENAI_API_KEY?.trim() ||
      (envs.OPENAI_BASE_URL !== undefined && envs.OPENAI_BASE_URL !== endpoint.baseUrl) ||
      (envs.OPENAI_MODEL !== undefined && envs.OPENAI_MODEL !== 'project')
    )
      throw unavailable();
    return {
      envs: { ...envs, OPENAI_BASE_URL: endpoint.baseUrl, OPENAI_MODEL: 'project' },
      hostname: endpoint.hostname,
    };
  } catch {
    throw unavailable();
  }
}
