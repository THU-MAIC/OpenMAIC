import { Type, type Static } from 'typebox';

import { text } from '../utils/typebox';

export const RUNTIME_DIAGNOSTIC_CODES = [
  'interactive-load-failure',
  'interactive-load-timeout',
  'interactive-ready-failure',
  'interactive-ready-timeout',
  'interactive-runtime-failure',
] as const;

export const RuntimeDiagnosticCodeSchema = Type.Enum(RUNTIME_DIAGNOSTIC_CODES);
export type RuntimeDiagnosticCode = Static<typeof RuntimeDiagnosticCodeSchema>;

export const RuntimeDiagnosticSchema = Type.Object({
  sceneId: text({ min: 1 }),
  code: RuntimeDiagnosticCodeSchema,
  message: text({ max: 1200 }),
});
export type RuntimeDiagnostic = Static<typeof RuntimeDiagnosticSchema>;
