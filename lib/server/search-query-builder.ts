import { parseJsonResponse, type AICallFn } from '@openmaic/generation';
import { createLogger } from '@/lib/logger';
import { buildPrompt, PROMPT_IDS } from '@/lib/prompts';
import { serviceCallRefusal } from './service-calls/refusal';

const log = createLogger('SearchQuery');
export const SEARCH_QUERY_REWRITE_EXCERPT_LENGTH = 7000;

export interface SearchQueryBuildResult {
  query: string;
  rewriteAttempted: boolean;
  rawRequirementLength: number;
  finalQueryLength: number;
  hasPdfContext: boolean;
}

function compact(text: string) {
  return text.replace(/\s+/g, ' ').trim();
}

export async function buildSearchQuery(
  requirement: string,
  pdfText: string | undefined,
  aiCall?: AICallFn,
): Promise<SearchQueryBuildResult> {
  const query = compact(requirement);
  const excerpt = compact(pdfText ?? '').slice(0, SEARCH_QUERY_REWRITE_EXCERPT_LENGTH);
  const hasPdfContext = Boolean(excerpt);
  const fallback = {
    query,
    hasPdfContext,
    rewriteAttempted: query.length > 400 || hasPdfContext,
    rawRequirementLength: query.length,
    finalQueryLength: query.length,
  };
  if (!query || !fallback.rewriteAttempted) return fallback;
  if (!aiCall) {
    log.warn('No model available for search query rewriting');
    return fallback;
  }
  const prompt = buildPrompt(PROMPT_IDS.WEB_SEARCH_QUERY_REWRITE, {
    requirement: query,
    pdfExcerpt: excerpt || 'None',
  });
  if (!prompt) {
    log.warn('Missing search query prompt');
    return fallback;
  }
  try {
    const response = await aiCall(prompt.system, prompt.user);
    const parsed = parseJsonResponse<{ query: string }>(response);
    const rewritten = compact(parsed?.query || '').slice(0, 350);
    if (rewritten) return { ...fallback, query: rewritten, finalQueryLength: rewritten.length };
    log.warn('Empty search query from model');
  } catch (error) {
    if (serviceCallRefusal(error)) throw error;
    log.warn('Search query rewrite failed');
  }
  return fallback;
}
