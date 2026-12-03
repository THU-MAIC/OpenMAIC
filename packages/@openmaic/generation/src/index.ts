export type {
  AICallFn,
  AgentInfo,
  GeneratedSlideData,
  GenerationResult,
  SceneGenerationContext,
} from './pipeline-types.js';

export {
  extractInteractiveElements,
  extractWidgetConfig,
  generateSceneActions,
  generateSceneContent,
  generateWidgetContent,
  PBLGenerationError,
  resolveImageIds,
} from './scene-generator.js';
export type {
  SceneActionsOptions,
  SceneContentFailure,
  SceneContentFailureCode,
  SceneContentOptions,
} from './scene-generator.js';
export { renderScenePrompt } from './scene-prompts.js';
export type {
  RenderedScenePrompt,
  ScenePromptId,
  SlideContentPromptOptions,
} from './scene-prompts.js';
export { buildCompleteScene } from './scene-builder.js';
export type { BuildCompleteSceneOptions } from './scene-builder.js';
export {
  DEFAULT_MAX_DELAY_MS,
  isAbortError,
  isRetryableGenerationError,
  withGenerationRetry,
} from './generation-retry.js';
export type { GenerationRetryEvent, GenerationRetryOptions } from './generation-retry.js';
export { parseActionsFromStructuredOutput } from './action-parser.js';
export {
  plainSpeechText,
  speechMathSpans,
  recoverJsonLatexEscapes,
  speechForTts,
  splitSpeechFormulaPairs,
  stripInlineLatexForPlainTts,
} from '@openmaic/dsl';
export type { SpeechFormulaViews } from '@openmaic/dsl';
export { postProcessInteractiveHtml } from './interactive-post-processor.js';
export { generatePBLV2ProjectSingleCall } from './pbl/planner-single-call.js';
export type { PlannerSingleCallFn } from './pbl/planner-single-call.js';
export type { PBLPlannerV2Input, PriorQuizResult } from './pbl/types.js';
export {
  MAX_SYNTHESIS_STAGES,
  PlannerV2Error,
  SCENARIO_SCHEMA_VERSION,
  applyPlannerProficiency,
  buildPlannerSystemPrompt,
  buildScenarioDesignBlock,
  emptyProject,
  instructorProjectAnchor,
  newId,
  normalizeSynthesisChecks,
  plannerCompletionGaps,
} from './pbl/planner-core.js';
export type { PlannerV2Callbacks, PlannerV2ProgressEvent } from './pbl/planner-core.js';
export { loadPBLV2Prompt } from './pbl/prompts/loader.js';
export {
  MAX_ENGAGEMENT_EVENTS,
  capEngagementEvents,
  microtaskEngagement,
  milestoneSynthesisSatisfied,
  recordEvent,
} from './pbl/operations/kernel/engagement.js';
export * from './pbl/operations/kernel/proficiency.js';
export * from './pbl/operations/kernel/progress.js';
export * from './pbl/operations/kernel/runtime-events.js';
export * from './pbl/operations/kernel/task-completion.js';
export type {
  CompleteScene,
  CompleteSceneContent,
  GeneratedInteractiveContent,
  GeneratedPBLContent,
  GeneratedQuizContent,
  GeneratedSceneContent,
  GeneratedSlideContent,
  ScientificModel,
  WidgetConfig,
} from './scene-types.js';

export {
  DEFAULT_LANGUAGE_DIRECTIVE,
  applyOutlineFallbacks,
  buildOutlinePrompt,
  generateSceneOutlinesFromRequirements,
  normalizeCourseSubject,
  sanitizeProceduralSkillOutline,
} from './outline-generator.js';
export type {
  OutlineFallbackOptions,
  OutlineGenerationOptions,
  OutlinePromptContext,
} from './outline-generator.js';
export { changeOutlineType } from './outline-type.js';
export { uniquifyMediaElementIds } from './outline-media.js';
export { partitionImagesForVision } from './outline-formatters.js';
export type { VisionImagePartition } from './outline-formatters.js';
export { parseJsonResponse } from './json-repair.js';
export type { JsonParsingOptions } from './json-repair.js';
export { noopGenerationLogger } from './logger.js';
export type { GenerationLogger } from './logger.js';
export {
  buildCourseContext,
  buildLanguageText,
  buildVisionUserContent,
  parseBase64DataUrl,
  formatAgentsForPrompt,
  formatImageDescription,
  formatImagePlaceholder,
  formatTeacherPersonaForPrompt,
} from './prompt-formatters.js';
export { OUTLINE_ASPECT_RATIOS, formatOutlineAspectRatios } from './outline-types.js';
export type {
  ImageMapping,
  MediaGenerationRequest,
  PdfImage,
  SceneOutline,
  UserRequirements,
  WidgetOutline,
  WidgetVariable,
  WidgetType,
} from './outline-types.js';

export * from './prompts/index.js';

export {
  rewriteInteractiveLibraries,
  mapInteractiveLibraryUrl,
} from './interactive-library-mapper.js';
export {
  INTERACTIVE_LIBRARIES,
  interactiveLibraryPrompt,
  interactiveLibraryUrl,
} from './interactive-libraries.js';
