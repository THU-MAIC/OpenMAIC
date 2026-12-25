/**
 * The pinned transports for image/video provider requests.
 *
 * A provider base URL may come from the caller (honored when the provider is
 * not server-managed) and runs under the operator address policy — the one the
 * routes validated it against (`allowLocalNetworks` unset falls back to
 * ALLOW_LOCAL_NETWORKS), so a self-hosted provider on a local network keeps
 * working when the operator opted in. A server-managed provider's base URL is
 * operator configuration and may point at a local network without the opt-in;
 * cloud metadata and reserved ranges stay refused under both policies. Either
 * way the connect address is pinned to the vetted DNS answers and a 3xx is
 * refused rather than followed.
 *
 * The adapters live in modules the settings UI also imports, so they cannot
 * import this server transport themselves; every server caller injects it
 * through the config's `fetchImpl`.
 */
import { APICallError } from 'ai';
import { isAbortError } from '@openmaic/generation';

import {
  providerFetch,
  resolveAllowLocalNetworks,
  type ProviderFetchPolicy,
} from '@/lib/server/provider-fetch';
import { MAX_PROVIDER_MEDIA_BYTES } from '@/lib/media/bounded-download';
import type { MediaProviderFetch } from '@/lib/media/types';

/**
 * Decoded-body ceiling for the provider API answers these transports carry:
 * JSON task envelopes and inline base64 images (several large images in one
 * answer fit well inside it). Finished-clip downloads use the media ceiling.
 */
export const MAX_MEDIA_PROVIDER_RESPONSE_BYTES = 64 * 1024 * 1024;

const MEDIA_PROVIDER_POLICY: ProviderFetchPolicy = {
  allowLocalNetworks: undefined,
  rejectRedirects: true,
  maxResponseBytes: MAX_MEDIA_PROVIDER_RESPONSE_BYTES,
};

const PUBLIC_MEDIA_PROVIDER_POLICY: ProviderFetchPolicy = {
  allowLocalNetworks: false,
  rejectRedirects: true,
  maxResponseBytes: MAX_MEDIA_PROVIDER_RESPONSE_BYTES,
};

const MANAGED_MEDIA_PROVIDER_POLICY: ProviderFetchPolicy = {
  allowLocalNetworks: true,
  rejectRedirects: true,
  maxResponseBytes: MAX_MEDIA_PROVIDER_RESPONSE_BYTES,
};

/** Transport for a caller-supplied (or catalog default) provider base URL. */
export const mediaProviderFetch: MediaProviderFetch = (input, init) =>
  providerFetch(input, init, MEDIA_PROVIDER_POLICY);

/** Strict public-only transport for workspace-configured custom media endpoints. */
export const publicMediaProviderFetch: MediaProviderFetch = (input, init) =>
  providerFetch(input, init, PUBLIC_MEDIA_PROVIDER_POLICY);

/** Transport for a server-managed provider, whose base URL is operator configuration. */
export const managedMediaProviderFetch: MediaProviderFetch = (input, init) =>
  providerFetch(input, init, MANAGED_MEDIA_PROVIDER_POLICY);

/**
 * Transport for downloading a finished clip from a provider-returned file URI
 * (`VideoGenerationConfig.downloadFetchImpl`). Unlike the transports above it
 * follows a redirect — a file URI may answer with one to storage — but every
 * hop is re-validated under the operator address policy, pinned to the vetted
 * DNS answers, and stripped of credential headers once it leaves the origin.
 */
export const mediaDownloadFetch: MediaProviderFetch = (input, init) =>
  providerFetch(input, init, {
    allowLocalNetworks: undefined,
    maxResponseBytes: MAX_PROVIDER_MEDIA_BYTES,
  });

/**
 * {@link mediaDownloadFetch} for a server-managed provider: its origin may sit
 * on a local network, but the hops it redirects to stay on the operator policy.
 */
export const managedMediaDownloadFetch: MediaProviderFetch = (input, init) =>
  providerFetch(input, init, {
    allowLocalNetworks: true,
    redirectAllowLocalNetworks: resolveAllowLocalNetworks(),
    maxResponseBytes: MAX_PROVIDER_MEDIA_BYTES,
  });

/** `config` with the pinned media transport for its provider installed. */
export function withMediaProviderFetch<T extends object>(
  config: T,
  managed: boolean,
  userEndpoint = false,
): T & { fetchImpl: MediaProviderFetch } {
  return {
    ...config,
    fetchImpl: managed
      ? managedMediaProviderFetch
      : userEndpoint
        ? publicMediaProviderFetch
        : mediaProviderFetch,
  };
}

/**
 * {@link withMediaProviderFetch} for video generation, also installing the
 * redirect-following transport for the finished clip's download.
 */
export function withVideoProviderFetch<T extends object>(
  config: T,
  managed: boolean,
): T & { fetchImpl: MediaProviderFetch; downloadFetchImpl: MediaProviderFetch } {
  return {
    ...withMediaProviderFetch(config, managed),
    downloadFetchImpl: managed ? managedMediaDownloadFetch : mediaDownloadFetch,
  };
}

/**
 * Runs a call to an image or video provider over the transport of `config`.
 * What an adapter throws is only a text; here it gets the HTTP status and body
 * of the answer it gave up on, and a request without an answer fails as the AI
 * SDK's own do, with an `APICallError` that has none, so that a failed image is
 * told by the same codes as any other model call.
 */
export async function callMediaProvider<C extends { fetchImpl?: MediaProviderFetch }, T>(
  config: C,
  call: (config: C) => Promise<T>,
): Promise<T> {
  const { fetchImpl } = config;
  if (!fetchImpl) return call(config);
  let refusal: Response | undefined;
  const watched: MediaProviderFetch = async (input, init) => {
    refusal = undefined;
    try {
      const response = await fetchImpl(input, init);
      if (!response.ok) refusal = response.clone();
      return response;
    } catch (error) {
      if (init?.signal?.aborted || isAbortError(error)) throw error;
      throw new APICallError({
        message: error instanceof Error ? error.message : String(error),
        url: String(input),
        requestBodyValues: undefined,
        cause: error,
        isRetryable: false,
      });
    }
  };
  try {
    return await call({ ...config, fetchImpl: watched });
  } catch (error) {
    if (refusal && error instanceof Error) {
      const responseBody = await refusal.text().catch(() => undefined);
      Object.assign(error, { statusCode: refusal.status, responseBody });
    }
    throw error;
  }
}
