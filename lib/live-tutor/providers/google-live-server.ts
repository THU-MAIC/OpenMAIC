import { createLogger } from '@/lib/logger';
import {
  assertDeploymentModelAuthorized,
  deploymentAuthorizedModels,
  ModelAuthorizationError,
} from '@/lib/server/model-config/model-authorization';
import { deploymentConfig } from '@/lib/server/model-config/runtime';
import { proxyFetch } from '@/lib/server/proxy-fetch';
import type { LiveTutorSessionResponse } from '../types';
import type { LiveSessionProviderAdapter, LiveSessionResolutionContext } from './types';

const log = createLogger('GoogleLiveProvider');

const DEFAULT_GEMINI_LIVE_MODEL = 'models/gemini-3.8-live';
const GOOGLE_DEFAULT_ORIGIN = 'https://generativelanguage.googleapis.com';

function normalizeLiveModelName(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_GEMINI_LIVE_MODEL;
  return trimmed.startsWith('models/') ? trimmed : `models/${trimmed}`;
}

function isOfficialGoogleOrigin(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  try {
    return new URL(baseUrl).hostname === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

export const googleLiveSessionProvider: LiveSessionProviderAdapter = {
  providerId: 'google',

  async negotiate(
    ctx: LiveSessionResolutionContext,
    signal?: AbortSignal,
  ): Promise<LiveTutorSessionResponse | null> {
    if (!ctx.apiKey || !isOfficialGoogleOrigin(ctx.baseUrl)) {
      return null;
    }

    const now = Date.now();
    const expireTime = new Date(now + 30 * 60 * 1000).toISOString();
    const newSessionExpireTime = new Date(now + 2 * 60 * 1000).toISOString();
    const envLiveModel = process.env.GEMINI_LIVE_MODEL?.trim();
    let liveModel = normalizeLiveModelName(envLiveModel);
    let bareLiveModel = liveModel.replace(/^models\//, '');

    // Enforce deployment model allowlist before spending deployment credentials on the Live model
    // (workspace BYOK providers use the user's own API key, not the deployment allowlist).
    const usesDeploymentCreds = ctx.resolution?.providerSource
      ? ctx.resolution.providerSource === 'deployment'
      : Boolean(ctx.serverManaged);

    if (usesDeploymentCreds) {
      const { layer: deployment } = deploymentConfig();
      if (deployment?.config) {
        const deploymentProviderId = ctx.resolution?.providerId ?? ctx.providerId;
        const authorizedModels = deploymentAuthorizedModels(
          deployment.config,
          deploymentProviderId,
          'chat',
        );
        if (!authorizedModels.includes(bareLiveModel) && !envLiveModel) {
          const allowlistedLive = authorizedModels.find((m) => /\blive\b|-live\b/i.test(m));
          if (allowlistedLive) {
            bareLiveModel = allowlistedLive;
            liveModel = normalizeLiveModelName(allowlistedLive);
          }
        }
        try {
          assertDeploymentModelAuthorized(
            deployment.config,
            deploymentProviderId,
            bareLiveModel,
            'chat',
          );
        } catch (authErr) {
          if (authErr instanceof ModelAuthorizationError) {
            log.warn(
              `Live model "${bareLiveModel}" is not in deployment allowlist for provider "${deploymentProviderId}"; falling back to turn-based mode.`,
            );
            return null;
          }
          throw authErr;
        }
      }
    }

    try {
      const tokenResp = await proxyFetch(
        `${GOOGLE_DEFAULT_ORIGIN}/v1alpha/auth_tokens`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': ctx.apiKey,
          },
          signal,
          body: JSON.stringify({
            uses: 1,
            expireTime,
            newSessionExpireTime,
            bidiGenerateContentSetup: {
              model: liveModel,
            },
          }),
        },
        ctx.resolution?.proxy ? { proxy: ctx.resolution.proxy } : undefined,
      );

      if (!tokenResp.ok) {
        log.warn(
          `Gemini ephemeral token request returned HTTP ${tokenResp.status}; falling back to turn-based mode.`,
        );
        return null;
      }

      const tokenData = (await tokenResp.json()) as { name?: string };
      if (!tokenData.name) return null;

      return {
        mode: 'gemini-live',
        wsUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(tokenData.name)}`,
        model: liveModel,
        expiresAt: expireTime,
      };
    } catch (tokenErr) {
      log.warn('Failed to mint Gemini Live ephemeral token; using turn-based mode:', tokenErr);
      return null;
    }
  },
};
