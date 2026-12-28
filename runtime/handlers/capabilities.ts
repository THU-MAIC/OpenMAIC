/**
 * `GET /v1/capabilities`: the versions, the enabled features and the caller.
 */
import { CONTRACT_VERSION, type RuntimeFeature } from '@/runtime/contract';
import { callerPrincipal } from '@/runtime/server/auth';
import { json, type OperationHandler } from '@/runtime/server/handler';
import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import packageJson from '@/package.json';

/** The features this runtime serves. A feature is listed once its handlers land. */
export const enabledFeatures = (): RuntimeFeature[] => [
  'generations',
  'courses',
  'folders',
  // Only where the agent is enabled: nobody would answer or follow them otherwise.
  ...(isAgentRuntimeConfigured() ? (['sessions', 'skills', 'pbl-studies'] as const) : []),
  'materials',
  'imports',
  'exports',
  'model-settings',
  'agents',
  'usage',
  'notifications',
  'profile',
  'preferences',
  'speech',
  'plans',
];

export const getCapabilities: OperationHandler<'getCapabilities'> = async ({ caller }) =>
  json(200, {
    contractVersion: CONTRACT_VERSION,
    runtimeVersion: packageJson.version,
    features: enabledFeatures(),
    principal: callerPrincipal(caller),
  });
