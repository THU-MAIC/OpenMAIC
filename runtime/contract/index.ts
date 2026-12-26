/**
 * The Runtime contract, as the runtime itself uses it: the TypeBox schemas
 * and the operation table. Clients use the generated SDK
 * (`./generated/sdk.ts`) and OpenAPI document (`./generated/openapi.json`)
 * instead, which need no TypeBox.
 */
export * from './schema/common';
export * from './schema/pbl-studies';
export * from './schema/error-codes';
export * from './schema/capabilities';
export * from './schema/generations';
export * from './schema/courses';
export * from './schema/quizzes';
export * from './schema/classroom-chats';
export * from './schema/folders';
export * from './schema/sessions';
export * from './schema/materials';
export * from './schema/renders';
export * from './schema/imports';
export * from './schema/exports';
export * from './schema/notifications';
export * from './schema/connection';
export * from './schema/profile';
export * from './schema/preferences';
export * from './schema/model-settings';
export * from './schema/plans';
export * from './schema/speech';
export * from './schema/skills';
export * from './schema/agents';
export * from './schema/usage';
export * from './schema/sandbox-settings';
export { namedSchemas, operations } from './routes';
export type { OperationDefinition, OperationId, OperationResponse } from './routes';
export { CONTRACT_VERSION } from './version';
