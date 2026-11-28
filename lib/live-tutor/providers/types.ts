import type { LiveTutorSessionResponse, WhiteboardOp } from '../types';

export interface LiveSessionResolutionContext {
  providerId: string;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  serverManaged?: boolean;
  resolution?: {
    providerId?: string;
    providerSource?: string;
    proxy?: string;
  };
}

/**
 * Server-side provider adapter for negotiating a real-time bidirectional
 * audio/video tutoring session (e.g. minting a short-lived ephemeral token).
 */
export interface LiveSessionProviderAdapter {
  readonly providerId: string;
  negotiate(
    ctx: LiveSessionResolutionContext,
    signal?: AbortSignal,
  ): Promise<LiveTutorSessionResponse | null>;
}

export type LiveTransportEvent =
  | { type: 'setupComplete' }
  | { type: 'toolCalls'; ops: WhiteboardOp[]; rawResponses: Array<Record<string, unknown>> }
  | { type: 'interrupted' }
  | { type: 'audioChunk'; base64Pcm24k: string }
  | { type: 'modelText'; text: string }
  | { type: 'outputTranscript'; text: string }
  | { type: 'inputTranscript'; text: string }
  | { type: 'turnComplete' };

/**
 * Client-side wire-protocol adapter for real-time multimodal tutor sockets.
 * Keeps provider-specific JSON framing out of the shared React hook.
 */
export interface LiveClientTransport {
  buildSetupMessage(model: string, systemInstruction: string): string;
  buildVideoFrameMessage(base64Jpeg: string): string;
  buildAudioChunkMessage(base64Pcm16k: string): string;
  buildClientTurnMessage(text: string, turnComplete: boolean): string;
  buildToolResponseMessage(rawResponses: Array<Record<string, unknown>>): string;
  parseIncomingMessage(rawJson: string): LiveTransportEvent[];
}
