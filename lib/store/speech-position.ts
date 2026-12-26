import { create } from 'zustand';
import type { SpeechPosition } from '@/lib/audio/browser-speech-player';

/**
 * Where the voice is in the lecture line being spoken.
 *
 * It changes with every word, so it has its own store: only the text that
 * follows the voice re-renders, not the classroom around it.
 */
interface SpeechPositionState {
  /** The line the position belongs to; null when nothing is being spoken. */
  text: string | null;
  position: SpeechPosition | null;
  report: (text: string, position: SpeechPosition) => void;
  clear: () => void;
}

export const useSpeechPositionStore = create<SpeechPositionState>((set) => ({
  text: null,
  position: null,
  report: (text, position) => set({ text, position }),
  clear: () => set({ text: null, position: null }),
}));
