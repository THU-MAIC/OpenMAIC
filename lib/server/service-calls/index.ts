/** What a host registers; the rest of this directory is called by the server itself. */
export { configureServiceCalls } from './registry';
export type {
  ServiceCallContext,
  ServiceCallDocument,
  ServiceCallHooks,
  ServiceCallKind,
  ServiceCallRefusal,
} from './types';
