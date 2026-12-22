/**
 * `GET /v1/capabilities`: the versions, the enabled features and the caller.
 */
import { CONTRACT_VERSION, type RuntimeFeature } from '@/runtime/contract';
import { callerPrincipal } from '@/runtime/server/auth';
import { json, type OperationHandler } from '@/runtime/server/handler';
import packageJson from '@/package.json';

/** The features this runtime serves. A feature is listed once its handlers land. */
export const ENABLED_FEATURES: readonly RuntimeFeature[] = [
  'generations',
  'courses',
  'folders',
  'notifications',
];

export const getCapabilities: OperationHandler<'getCapabilities'> = async ({ caller }) =>
  json(200, {
    contractVersion: CONTRACT_VERSION,
    runtimeVersion: packageJson.version,
    features: [...ENABLED_FEATURES],
    principal: callerPrincipal(caller),
  });
