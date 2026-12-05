/**
 * Atlas Cloud defaults shared by the browser-safe media catalogs and the Atlas
 * Cloud adapters. Plain data only: the catalogs must not import adapters.
 *
 * Media models run on Atlas Cloud's own async task API under `/api/v1/model`,
 * not on the OpenAI-compatible `/v1` endpoint the LLM provider uses.
 */
export const ATLASCLOUD_MEDIA_DEFAULT_BASE_URL = 'https://api.atlascloud.ai';
