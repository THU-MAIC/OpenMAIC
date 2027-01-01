/**
 * The six capabilities the settings page lists, and the root slots each one
 * is made of. Speech is one capability over two slots (synthesis and
 * recognition) and the web one over search and fetch; the page shows them as
 * one row each, and the service sheet lets the two halves be set apart.
 */
import {
  FileText,
  Globe,
  Image as ImageIcon,
  MessageSquareText,
  Video,
  Volume2,
  type LucideIcon,
} from 'lucide-react';

import type { SlotCapability } from '@/lib/config/model-slots';

export type CapabilityGroupId = 'chat' | 'voice' | 'image' | 'video' | 'document' | 'web';

export interface CapabilityPart {
  capability: SlotCapability;
  /** The root slot the capability uses unless a scenario overrides it. */
  slot: string;
  nameKey: string;
}

export interface CapabilityGroup {
  id: CapabilityGroupId;
  nameKey: string;
  icon: LucideIcon;
  /** The colour of its icon where the capabilities are listed (`settings.css`). */
  hue: 'violet' | 'blue' | 'rose' | 'amber' | 'teal' | 'green';
  parts: readonly CapabilityPart[];
}

export const CAPABILITY_GROUPS: readonly CapabilityGroup[] = [
  {
    id: 'chat',
    nameKey: 'settings.capability.chat',
    icon: MessageSquareText,
    hue: 'violet',
    parts: [{ capability: 'chat', slot: 'llm', nameKey: 'settings.capability.chat' }],
  },
  {
    id: 'voice',
    nameKey: 'settings.capability.voice',
    icon: Volume2,
    hue: 'blue',
    parts: [
      { capability: 'tts', slot: 'tts', nameKey: 'settings.tokenPlan.capTts' },
      { capability: 'asr', slot: 'asr', nameKey: 'settings.tokenPlan.capAsr' },
    ],
  },
  {
    id: 'image',
    nameKey: 'settings.capability.image',
    icon: ImageIcon,
    hue: 'rose',
    parts: [{ capability: 'image', slot: 'image', nameKey: 'settings.capability.image' }],
  },
  {
    id: 'video',
    nameKey: 'settings.capability.video',
    icon: Video,
    hue: 'amber',
    parts: [{ capability: 'video', slot: 'video', nameKey: 'settings.capability.video' }],
  },
  {
    id: 'document',
    nameKey: 'settings.capability.document',
    icon: FileText,
    hue: 'teal',
    parts: [{ capability: 'document', slot: 'document', nameKey: 'settings.capability.document' }],
  },
  {
    id: 'web',
    nameKey: 'settings.capability.web',
    icon: Globe,
    hue: 'green',
    parts: [
      { capability: 'webSearch', slot: 'webSearch', nameKey: 'settings.tokenPlan.capWebSearch' },
      { capability: 'webFetch', slot: 'webFetch', nameKey: 'settings.tokenPlan.capWebFetch' },
    ],
  },
];

export function groupOf(id: CapabilityGroupId): CapabilityGroup {
  return CAPABILITY_GROUPS.find((group) => group.id === id) ?? CAPABILITY_GROUPS[0];
}
