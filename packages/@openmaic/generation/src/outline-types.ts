import type { WidgetType } from '@openmaic/dsl';

export type { WidgetType } from '@openmaic/dsl';

/** Image extracted from a source document with metadata used by outline prompts. */
export interface PdfImage {
  id: string;
  src: string;
  pageNumber: number;
  description?: string;
  storageId?: string;
  width?: number;
  height?: number;
  originalId?: string;
  sourceDocumentId?: string;
  sourceDocumentName?: string;
  sourceDocumentOrder?: number;
  visionPriority?: number;
}

export type ImageMapping = Record<string, string>;

/** Free-form requirements accepted by outline generation. */
export interface UserRequirements {
  requirement: string;
  userNickname?: string;
  userBio?: string;
  webSearch?: boolean;
  interactiveMode?: boolean;
  taskEngineMode?: boolean;
}

/**
 * A controllable simulation variable. Outlines may list plain names or records
 * such as `{ name: 'angle', range: [0, 90], unit: 'deg' }`.
 */
export interface WidgetVariable {
  name?: string;
  label?: string;
  range?: unknown;
  min?: number;
  max?: number;
  unit?: string;
  [key: string]: unknown;
}

/**
 * Widget configuration for an interactive scene. Producers (outline prompts,
 * agent tools) send open objects, so fields beyond the ones listed here, such
 * as controls or readouts, are expected and are passed to the widget prompt as
 * additional design requirements.
 */
export interface WidgetOutline {
  concept?: string;
  keyVariables?: Array<string | WidgetVariable>;
  /** Free-text description of the intended interactions and layout. */
  designIdea?: string;
  diagramType?: 'flowchart' | 'mindmap' | 'hierarchy' | 'system';
  language?: 'python' | 'javascript' | 'typescript' | 'java' | 'cpp';
  gameType?: 'quiz' | 'puzzle' | 'strategy' | 'card' | 'action';
  visualizationType?: 'molecular' | 'solar' | 'anatomy' | 'geometry' | 'physics' | 'custom';
  objects?: string[];
  interactions?: string[];
  procedureType?: 'repair' | 'assembly' | 'inspection' | 'operation' | 'custom';
  task?: string;
  tools?: string[];
  steps?: string[];
  successCriteria?: string[];
  errorConsequences?: string[];
  challenge?: string;
  playerControls?: string[];
  nodeCount?: number;
  nodes?: Array<{
    id: string;
    label: string;
    parentId?: string;
    icon?: string;
    details?: string;
  }>;
  challengeType?: string;
  [key: string]: unknown;
}

/** The aspect ratios an outline's media request may name. */
export const OUTLINE_ASPECT_RATIOS = ['16:9', '4:3', '1:1', '9:16'] as const;

/**
 * Aspect ratios as the outline prompt lists them (`"16:9", "1:1"`); all of
 * {@link OUTLINE_ASPECT_RATIOS} when none are given.
 */
export function formatOutlineAspectRatios(ratios?: readonly string[]): string {
  return (ratios ?? OUTLINE_ASPECT_RATIOS).map((ratio) => `"${ratio}"`).join(', ');
}

export interface MediaGenerationRequest {
  type: 'image' | 'video';
  prompt: string;
  elementId: string;
  aspectRatio?: (typeof OUTLINE_ASPECT_RATIOS)[number];
  style?: string;
}

/** A generation-ready description of one course scene. */
export interface SceneOutline {
  id: string;
  type: 'slide' | 'quiz' | 'interactive' | 'pbl';
  title: string;
  description: string;
  keyPoints: string[];
  /**
   * Slide only: a designer brief for the page's look (what it shows at a
   * glance, visual style, layout regions). Direction for the generator, never
   * page text; content stays in `description` and `keyPoints`.
   */
  design?: string;
  teachingObjective?: string;
  estimatedDuration?: number;
  order: number;
  languageNote?: string;
  suggestedImageIds?: string[];
  mediaGenerations?: MediaGenerationRequest[];
  quizConfig?: {
    questionCount: number;
    difficulty: 'easy' | 'medium' | 'hard';
    questionTypes: ('single' | 'multiple' | 'text')[];
  };
  /**
   * @deprecated Use widgetType + widgetOutline instead
   * Legacy interactive config - kept for backward compatibility only
   */
  interactiveConfig?: {
    conceptName: string;
    conceptOverview: string;
    designIdea: string;
    subject?: string;
  };
  pblConfig?: {
    projectTopic: string;
    projectDescription: string;
    targetSkills: string[];
    issueCount?: number;
    /** Explicit choice. Leave unset for automatic selection at generation time. */
    projectMode?: 'coding' | 'practice';
    /** Outline suggestion, subject to the final project brief and runtime capabilities. */
    recommendedMode?: 'coding' | 'practice';
    scenarioRoleplay?: boolean;
    scenarioBrief?: string;
  };
  widgetType?: WidgetType;
  widgetOutline?: WidgetOutline;
}
