import type { VideoAspectRatio, VideoGenerationConfig, VideoResolution } from '../types';
import type { VideoOptionChoices } from '../video-capabilities';
import { mediaFetchFor } from '../media-fetch';
import { OPENROUTER_DEFAULT_BASE_URL } from '../openrouter-defaults';
import { openRouterBaseUrl, openRouterHeaders } from './openrouter-image-adapter';

interface CatalogModel {
  id: string;
  supported_durations?: number[] | null;
  supported_resolutions?: string[] | null;
  supported_aspect_ratios?: string[] | null;
}

// An unlisted ID (or a gateway 404) is a resolved result. Returning it keeps
// the agent's schema and submission on the same lookup.
const UNLISTED_MODEL: VideoOptionChoices = {
  source: 'legacy',
  aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
  resolutions: ['480p', '720p', '1080p'],
  durations: { values: [4, 5, 6, 8, 10] },
  defaults: { aspectRatio: '16:9', resolution: '480p', duration: 4 },
};

// Only the public, credential-free list is shared. A gateway can have its own
// models and may return different lists for different keys.
let catalog: { expires: number; models: Promise<CatalogModel[]> } | undefined;

async function fetchModels(config: VideoGenerationConfig, base: string): Promise<CatalogModel[]> {
  const response = await mediaFetchFor(config)(`${base}/videos/models`, {
    headers: base === OPENROUTER_DEFAULT_BASE_URL ? {} : openRouterHeaders(config.apiKey),
    signal: AbortSignal.timeout(5000),
    redirect: 'manual',
  });
  if (!response.ok) {
    await response.body?.cancel();
    // A compatible gateway may implement generation without a catalog.
    if (response.status === 404 && base !== OPENROUTER_DEFAULT_BASE_URL) return [];
    throw new Error(`OpenRouter video catalog returned ${response.status}`);
  }
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error('Invalid OpenRouter video catalog');
  return data;
}

function modelsFor(config: VideoGenerationConfig): Promise<CatalogModel[]> {
  const base = openRouterBaseUrl(config.baseUrl);
  if (base !== OPENROUTER_DEFAULT_BASE_URL) return fetchModels(config, base);
  if (catalog && Date.now() < catalog.expires) return catalog.models;
  const models = fetchModels(config, base).catch((error) => {
    catalog = undefined;
    throw error;
  });
  catalog = { expires: Date.now() + 5 * 60_000, models };
  return models;
}

/** The catalog lists discrete values, sometimes for only one field, and no defaults. */
export async function openRouterVideoOptions(
  config: VideoGenerationConfig,
): Promise<VideoOptionChoices> {
  const models = await modelsFor(config);
  const row = models.find((entry) => entry?.id === config.model);
  if (!row) return UNLISTED_MODEL;

  // Only option values go into the agent schema and outline prompt.
  const durations = row.supported_durations?.filter(
    (value) => Number.isInteger(value) && (value > 0 || value === -1),
  );
  const resolutions = row.supported_resolutions
    ?.filter((value) => typeof value === 'string' && /^\d+[pk]$/i.test(value))
    .map((value) => value.toLowerCase() as VideoResolution);
  const aspectRatios = row.supported_aspect_ratios?.filter(
    (value): value is VideoAspectRatio =>
      typeof value === 'string' && (/^\d+:\d+$/.test(value) || value === 'adaptive'),
  );
  return {
    source: 'model',
    defaults: {},
    ...(durations?.length ? { durations: { values: durations } } : {}),
    ...(resolutions?.length ? { resolutions } : {}),
    ...(aspectRatios?.length ? { aspectRatios } : {}),
  };
}
