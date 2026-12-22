import type {
  Action,
  AgentVoiceConfig,
  GeneratedAgentConfig,
  InteractiveContent,
  PBLContent,
  PBLProjectPackageEntry,
  SceneContent,
  SceneType,
  Slide,
  VideoManifest,
  VoiceDesign,
} from '@openmaic/dsl';

export type ExportSceneContent = SceneContent | InteractiveContent | PBLContent;

export const CLASSROOM_ZIP_FORMAT_VERSION = 1;
export const CLASSROOM_ZIP_EXTENSION = '.maic.zip';

export interface ClassroomManifest<Content extends ExportSceneContent = ExportSceneContent> {
  formatVersion: number;
  requiredCapabilities?: string[];
  pblProjects?: PBLProjectPackageEntry[];
  exportedAt: string;
  appVersion: string;
  stage: ManifestStage;
  agents: ManifestAgent[];
  scenes: ManifestScene<Content>[];
  mediaIndex: Record<string, MediaIndexEntry>;
}

export interface ManifestStage {
  name: string;
  description?: string;
  language?: string;
  style?: string;
  videoManifest?: VideoManifest;
  createdAt: number;
  updatedAt: number;
  // Note: Stage.interactiveMode is intentionally NOT exported — it reflects the
  // original generation prompt branch, which imports can't faithfully reproduce.
}

export interface ManifestAgent {
  name: string;
  role: string;
  persona: string;
  avatar: string;
  color: string;
  priority: number;
  /** Bound TTS voice carried over from the stage roster, when present. */
  voiceConfig?: AgentVoiceConfig;
  /** 3-layer vocal descriptor carried over from the stage roster, when present. */
  voiceDesign?: VoiceDesign;
}

/**
 * Map a stage roster config to its portable manifest shape. Agent identity is
 * positional in the manifest (index into `manifest.agents`), so the id is
 * dropped; the voice fields travel verbatim.
 */
export function manifestAgentFromConfig(config: GeneratedAgentConfig): ManifestAgent {
  return {
    name: config.name,
    role: config.role,
    persona: config.persona,
    avatar: config.avatar,
    color: config.color,
    priority: config.priority,
    ...(config.voiceConfig ? { voiceConfig: config.voiceConfig } : {}),
    ...(config.voiceDesign ? { voiceDesign: config.voiceDesign } : {}),
  };
}

/**
 * Structurally validate a manifest voice binding. Manifests are parsed JSON
 * from user-supplied ZIPs, so the typed shape is a claim, not a guarantee: a
 * malformed binding is dropped (the agent itself survives) rather than being
 * written into the document and reaching the registry/TTS path.
 */
function sanitizeManifestVoiceConfig(value: unknown): AgentVoiceConfig | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { providerId, modelId, voiceId } = value as Record<string, unknown>;
  if (typeof providerId !== 'string' || typeof voiceId !== 'string') return undefined;
  if (modelId !== undefined && typeof modelId !== 'string') return undefined;
  return { providerId, ...(modelId ? { modelId } : {}), voiceId };
}

/** Same contract as {@link sanitizeManifestVoiceConfig}, for the 3-layer descriptor. */
function sanitizeManifestVoiceDesign(value: unknown): VoiceDesign | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { identity, texture, delivery, gender } = value as Record<string, unknown>;
  if (typeof identity !== 'string' || typeof texture !== 'string' || typeof delivery !== 'string') {
    return undefined;
  }
  return {
    identity,
    texture,
    delivery,
    ...(gender === 'male' || gender === 'female' ? { gender } : {}),
  };
}

/**
 * Rebuild a stage roster config from a manifest agent under a freshly minted
 * id — the inverse of {@link manifestAgentFromConfig}, so an export/import
 * round trip preserves the roster (voice included) up to id renaming. The
 * voice fields are structurally validated on the way in; malformed ones are
 * dropped per field.
 */
export function agentConfigFromManifest(agent: ManifestAgent, id: string): GeneratedAgentConfig {
  const voiceConfig = sanitizeManifestVoiceConfig(agent.voiceConfig);
  const voiceDesign = sanitizeManifestVoiceDesign(agent.voiceDesign);
  return {
    id,
    name: agent.name,
    role: agent.role,
    persona: agent.persona,
    avatar: agent.avatar,
    color: agent.color,
    priority: agent.priority,
    ...(voiceConfig ? { voiceConfig } : {}),
    ...(voiceDesign ? { voiceDesign } : {}),
  };
}

export interface ManifestScene<Content extends ExportSceneContent = ExportSceneContent> {
  type: SceneType;
  title: string;
  order: number;
  content: Content;
  actions?: ManifestAction[];
  whiteboards?: Slide[];
  multiAgent?: {
    enabled: boolean;
    agentIndices: number[];
    directorPrompt?: string;
  };
}

export type ManifestAction = Omit<Action, 'audioId'> & {
  audioRef?: string;
  /**
   * Portable discussion-agent reference.
   * New exports use the agent's index in manifest.agents instead of runtime IDs.
   * Legacy ZIPs may still carry discussion.agentId directly.
   */
  agentIndex?: number;
};

export interface MediaIndexEntry {
  type: 'audio' | 'image' | 'generated';
  /** Original document ref; ZIP paths and refs are separate namespaces. */
  sourceRef?: string;
  mimeType?: string;
  format?: string;
  duration?: number;
  voice?: string;
  size?: number;
  prompt?: string;
  missing?: boolean;
}
