/**
 * Client for the workspace model settings: the `model-settings` resource of
 * the Runtime contract, which the web server forwards under `/api/v1`.
 *
 * Everything the settings UI shows comes from the server's view: slots,
 * providers, presets and the revision to write against (the resource's `seq`).
 * This module keeps one cached view per page and applies changes against its
 * revision. A stale revision (409 CONFLICT) or a slot the deployment has just
 * locked reloads the view, so the caller only has to tell the user.
 *
 * The types are imported from the server module as types only: nothing of it
 * runs in the browser.
 */
import { CHATGPT_PLAN_API, CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { sendCommand } from '@/lib/utils/runtime-command';
import {
  createRuntimeClient,
  RuntimeApiError,
  type ModelSettings,
  type ModelSettingsChange as RuntimeModelSettingsChange,
} from '@/runtime/contract/generated/sdk';
import { loadAccountModelDetails } from './account-models';
import type {
  ModelSettingsChange,
  ModelSettingsView,
  PresetView,
  ProviderView,
  SlotView,
  TargetView,
} from '@/lib/server/model-config/settings';

export type {
  ModelSettingsChange,
  ModelSettingsView,
  PresetView,
  ProviderView,
  SlotView,
  TargetView,
};

export interface ModelSettingsState {
  /**
   * `unavailable`: the server keeps no workspace settings (no persistence), so
   * models are whatever the deployment configures.
   */
  phase: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';
  /** The last view read; kept while a reload is in flight. */
  view: ModelSettingsView | null;
  error?: string;
}

export type ApplyResult =
  | { ok: true; view: ModelSettingsView }
  | {
      ok: false;
      /**
       * `conflict`: someone else changed the settings; the view was reloaded.
       * `locked`: the deployment locks a slot this change touched; reloaded too.
       * `invalid`: the server refused the change (message says why).
       * `unconfirmed`: the server took the request but its answer was lost, so
       * the change may or may not have been saved; the view was reloaded to
       * tell (`view`, when the reload worked).
       */
      reason: 'conflict' | 'locked' | 'invalid' | 'unavailable' | 'failed' | 'unconfirmed';
      code?: string;
      message: string;
      view?: ModelSettingsView;
    };

/** How the UI applies a change: with the view it was worked out from (see the client's apply). */
export type ApplyChange = (
  change: ModelSettingsChange,
  basis?: ModelSettingsView,
) => Promise<ApplyResult>;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The web routes that list an account's models, by the plan's id. */
const ACCOUNT_MODELS_URLS: Readonly<Record<string, string>> = {
  [CHATGPT_PLAN_PROVIDER_ID]: CHATGPT_PLAN_API.models,
};

/** The settings as the UI and the import of old browser settings know them. */
function viewOf({ seq, providers, ...settings }: ModelSettings): ModelSettingsView {
  return {
    ...settings,
    revision: seq === 0 ? null : seq,
    providers: providers.map(({ accountPlan, ...provider }) => {
      const accountModelsUrl = accountPlan && ACCOUNT_MODELS_URLS[accountPlan];
      return accountModelsUrl ? { ...provider, accountModelsUrl } : provider;
    }),
  } as ModelSettingsView;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A view's revision for ordering: none yet (null) is older than any. */
function revisionOf(view: ModelSettingsView | null): number {
  return view?.revision ?? -1;
}

export function createModelSettingsClient(fetchImpl: Fetch) {
  // No token: the web server resolves the owner from the page's own identity.
  const runtime = createRuntimeClient({ baseUrl: '/api', fetch: fetchImpl as typeof fetch });
  const idle: ModelSettingsState = { phase: 'idle', view: null };
  let state = idle;
  let loading: Promise<ModelSettingsState> | null = null;
  const listeners = new Set<() => void>();
  // Revisions are comparable only within one workspace. Forgetting the view
  // invalidates requests and edits that started under the previous owner.
  let workspace = 0;
  const workspaceChanged = {
    ok: false,
    reason: 'failed',
    message: 'The active workspace changed',
  } as const;
  // Within a workspace the higher revision wins, regardless of arrival order.
  // At equal revisions, a read begun before a later read or adoption is dropped.
  let sequence = 0;
  let latestRead = 0;
  let latestAdopted = 0;

  /** Whether a view that arrived (from a read begun at `started`, or a write's answer) replaces the one held. */
  const newer = (view: ModelSettingsView, started?: number) => {
    const inOrder = started === undefined || (started >= latestRead && started >= latestAdopted);
    // Nothing held (never read, or forgotten): only order can tell, so a read
    // begun before the view was forgotten does not bring it back.
    if (!state.view) return inOrder;
    const incoming = revisionOf(view);
    const held = revisionOf(state.view);
    return incoming !== held ? incoming > held : inOrder;
  };

  const setState = (next: ModelSettingsState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  function showView(next: ModelSettingsState) {
    setState(next);
    const view = next.view;
    if (next.phase !== 'ready' || !view?.providers?.some((provider) => provider.accountModelsUrl))
      return;
    // A slow provider cannot hold up the settings or replace a newer workspace/view.
    const started = sequence;
    void loadAccountModelDetails(view, fetchImpl).then((enriched) => {
      if (enriched && started === sequence && state.view === view)
        setState({ ...state, view: enriched });
    });
  }

  async function fetchView(): Promise<ModelSettingsState> {
    try {
      return { phase: 'ready', view: viewOf(await runtime.getModelSettings()) };
    } catch (error) {
      if (error instanceof RuntimeApiError && error.status === 404) {
        return { phase: 'unavailable', view: null };
      }
      return { phase: 'error', view: state.view, error: messageOf(error) };
    }
  }

  /**
   * Take a view as current (a write's answer, or one handed in from outside);
   * `null` forgets the held view. Numbered like a read, so reads begun before
   * it cannot put back what it replaced.
   */
  function adopt(view: ModelSettingsView | null) {
    latestAdopted = ++sequence;
    if (!view) {
      workspace++;
      loading = null;
    }
    showView(view ? { phase: 'ready', view } : idle);
  }

  /**
   * Read the view again. Concurrent calls share one request, unless `fresh`:
   * a read that must see a write just made starts its own, and the older one
   * is dropped when it answers.
   */
  function load({ fresh = false }: { fresh?: boolean } = {}): Promise<ModelSettingsState> {
    if (loading && !fresh) return loading;
    const owner = workspace;
    const number = (latestRead = ++sequence);
    setState({ ...state, phase: 'loading', error: undefined });
    const read = fetchView()
      .then((next) => {
        if (owner !== workspace) return idle;
        // A view is judged by its revision; an error or "unavailable" only by order.
        const superseded =
          next.phase === 'ready' && next.view
            ? !newer(next.view, number)
            : number < latestRead || number < latestAdopted;
        if (!superseded) {
          showView(next);
          return next;
        }
        // The newest read settles the phase; an older one leaves the state alone.
        if (number === latestRead && state.phase === 'loading') {
          setState({ ...state, phase: state.view ? 'ready' : 'idle' });
        }
        return state;
      })
      .finally(() => {
        if (loading === read) loading = null;
      });
    loading = read;
    return read;
  }

  /** Send a change; answers the revision it was saved as, or why it was not. */
  async function write(
    view: ModelSettingsView,
    change: ModelSettingsChange,
  ): Promise<{ ok: true; seq: number } | Extract<ApplyResult, { ok: false }>> {
    const body = {
      expectedSeq: view.revision ?? 0,
      change: change as RuntimeModelSettingsChange,
    };
    try {
      const { seq } = await sendCommand('model-settings', (idempotencyKey) =>
        runtime.updateModelSettings({ idempotencyKey, body }),
      );
      return { ok: true, seq };
    } catch (error) {
      const message = messageOf(error);
      // A lost request or answer, or a server or gateway error, may have been saved.
      if (!(error instanceof RuntimeApiError) || error.status >= 500) {
        return { ok: false, reason: 'unconfirmed', message };
      }
      const { status, code } = error;
      if (status === 404) {
        return { ok: false, reason: 'unavailable', message: 'Model settings are not available' };
      }
      if (status === 409) {
        return { ok: false, reason: code === 'SLOT_LOCKED' ? 'locked' : 'conflict', code, message };
      }
      return { ok: false, reason: status === 400 ? 'invalid' : 'failed', code, message };
    }
  }

  /**
   * Apply one change. It is sent against the revision of `basis`, the view it
   * was worked out from, so that when the settings changed since (a reload
   * landing meanwhile included) the server refuses it (409) rather than it
   * overwriting what it never saw; the caller works it out again from the
   * reloaded view. Without `basis`, the held view's revision.
   */
  async function apply(
    change: ModelSettingsChange,
    basis?: ModelSettingsView,
  ): Promise<ApplyResult> {
    const owner = workspace;
    if (loading) await loading;
    if (owner === workspace && !state.view && !basis) await load();
    if (owner !== workspace) return workspaceChanged;
    const view = basis ?? state.view;
    if (!view) {
      return state.phase === 'unavailable'
        ? { ok: false, reason: 'unavailable', message: 'Model settings are not available' }
        : { ok: false, reason: 'failed', message: state.error ?? 'Could not load the settings' };
    }

    const result = await write(view, change);
    if (owner !== workspace) return workspaceChanged;
    if (result.ok) {
      const { error } = await load({ fresh: true });
      if (owner !== workspace) return workspaceChanged;
      // The view that is current, which another change may have moved on.
      if (state.view && revisionOf(state.view) >= result.seq) return { ok: true, view: state.view };
      return {
        ok: false,
        reason: 'unconfirmed',
        message: error ?? 'Could not load the settings',
      };
    }
    if (result.reason === 'unavailable') {
      setState({ phase: 'unavailable', view: null });
    }
    if (
      result.reason === 'conflict' ||
      result.reason === 'locked' ||
      result.reason === 'unconfirmed'
    ) {
      const reloaded = await load({ fresh: true });
      if (owner !== workspace) return workspaceChanged;
      if (reloaded.view && (result.reason !== 'unconfirmed' || reloaded.phase === 'ready')) {
        return { ...result, view: reloaded.view };
      }
    }
    return result;
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    apply,
    adopt,
  };
}

export type ModelSettingsClient = ReturnType<typeof createModelSettingsClient>;

/** The page's shared client. */
export const modelSettingsClient = createModelSettingsClient((input, init) => fetch(input, init));

export function findSlot(view: ModelSettingsView, slot: string): SlotView | undefined {
  return view.slots?.find((entry) => entry.slot === slot);
}

/** Whether the workspace has a language model: the effective `llm` is assigned. */
export function isLlmConfigured(view: ModelSettingsView | null): boolean {
  return view ? findSlot(view, 'llm')?.effective.status === 'assigned' : false;
}

/**
 * Whether the first-run setup applies: no language model, nothing locks
 * `llm`, and users may add the provider the setup asks for.
 */
export function needsFirstRunSetup(view: ModelSettingsView | null): boolean {
  if (!view?.allowUserKeys) return false;
  const llm = findSlot(view, 'llm');
  return !!llm && !llm.locked && llm.effective.status === 'unassigned';
}
