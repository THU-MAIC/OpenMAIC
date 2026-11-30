import type { WhiteboardOp } from '../types';
import type { LiveClientTransport, LiveTransportEvent } from './types';

const GEMINI_LIVE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'write_whiteboard_step',
        description:
          'Write one clear guiding step or section heading onto the shared student whiteboard.',
        parameters: {
          type: 'OBJECT',
          properties: {
            content: {
              type: 'STRING',
              description: 'Plain text step or heading to write on the whiteboard.',
            },
            isHeading: {
              type: 'BOOLEAN',
              description: 'True if this is a short problem/section heading.',
            },
          },
          required: ['content'],
        },
      },
      {
        name: 'write_whiteboard_formula',
        description:
          'Write one clean LaTeX math formula onto the shared student whiteboard (no surrounding $ delimiters).',
        parameters: {
          type: 'OBJECT',
          properties: {
            latex: {
              type: 'STRING',
              description: 'LaTeX expression without $ or $$ delimiters.',
            },
          },
          required: ['latex'],
        },
      },
      {
        name: 'draw_whiteboard_diagram',
        description:
          'Draw a labeled vector diagram (triangles, shapes, lines, arrows, light rays, coordinate graphs, free-body diagrams) onto the shared whiteboard as a clean self-contained SVG.',
        parameters: {
          type: 'OBJECT',
          properties: {
            svg: {
              type: 'STRING',
              description:
                'Self-contained <svg viewBox="0 0 600 340" xmlns="http://www.w3.org/2000/svg">...</svg> using crisp shapes, lines, arrows, and readable text labels (no scripts or external links).',
            },
            caption: {
              type: 'STRING',
              description: 'Optional short title shown above the diagram.',
            },
          },
          required: ['svg'],
        },
      },
      {
        name: 'clear_whiteboard',
        description: 'Clear the shared whiteboard before starting a fresh problem.',
        parameters: {
          type: 'OBJECT',
          properties: {},
        },
      },
    ],
  },
];

export const geminiLiveClientTransport: LiveClientTransport = {
  buildSetupMessage(model: string, systemInstruction: string): string {
    return JSON.stringify({
      setup: {
        model,
        generationConfig: { responseModalities: ['AUDIO'] },
        outputAudioTranscription: {},
        inputAudioTranscription: {},
        realtimeInputConfig: {
          automaticActivityDetection: {
            startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
            prefixPaddingMs: 300,
          },
          activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
        },
        contextWindowCompression: {
          triggerTokens: 16000,
          slidingWindow: { targetTokens: 8000 },
        },
        tools: GEMINI_LIVE_TOOLS,
        systemInstruction: { parts: [{ text: systemInstruction }] },
      },
    });
  },

  buildVideoFrameMessage(base64Jpeg: string): string {
    return JSON.stringify({
      realtimeInput: { video: { mimeType: 'image/jpeg', data: base64Jpeg } },
    });
  },

  buildAudioChunkMessage(base64Pcm16k: string): string {
    return JSON.stringify({
      realtimeInput: {
        audio: { mimeType: 'audio/pcm;rate=16000', data: base64Pcm16k },
      },
    });
  },

  buildClientTurnMessage(text: string, turnComplete: boolean): string {
    return JSON.stringify({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete,
      },
    });
  },

  buildToolResponseMessage(rawResponses: Array<Record<string, unknown>>): string {
    return JSON.stringify({
      toolResponse: { functionResponses: rawResponses },
    });
  },

  parseIncomingMessage(rawJson: string): LiveTransportEvent[] {
    const events: LiveTransportEvent[] = [];
    const msg = JSON.parse(rawJson) as Record<string, unknown>;

    if ('setupComplete' in msg) {
      events.push({ type: 'setupComplete' });
      return events;
    }

    const toolCall = msg.toolCall as
      | {
          functionCalls?: Array<{
            id?: string;
            name?: string;
            args?: Record<string, unknown>;
          }>;
        }
      | undefined;

    if (toolCall?.functionCalls?.length) {
      const ops: WhiteboardOp[] = [];
      const rawResponses: Array<Record<string, unknown>> = [];
      for (const fc of toolCall.functionCalls) {
        const args = fc.args ?? {};
        if (fc.name === 'write_whiteboard_step' && typeof args.content === 'string') {
          ops.push({
            op: args.isHeading ? 'add_heading' : 'add_step',
            content: args.content,
          });
        } else if (fc.name === 'write_whiteboard_formula' && typeof args.latex === 'string') {
          ops.push({ op: 'add_formula', content: args.latex });
        } else if (fc.name === 'draw_whiteboard_diagram' && typeof args.svg === 'string') {
          ops.push({
            op: 'add_diagram',
            content: args.svg,
            caption: typeof args.caption === 'string' ? args.caption : undefined,
          });
        } else if (fc.name === 'clear_whiteboard') {
          ops.push({ op: 'clear' });
        }
        rawResponses.push({
          id: fc.id,
          name: fc.name,
          response: { result: 'ok' },
        });
      }
      events.push({ type: 'toolCalls', ops, rawResponses });
    }

    const serverContent = msg.serverContent as
      | {
          interrupted?: boolean;
          turnComplete?: boolean;
          modelTurn?: {
            parts?: Array<{
              text?: string;
              thought?: boolean;
              inlineData?: { mimeType?: string; data?: string };
            }>;
          };
          outputTranscription?: { text?: string };
          inputTranscription?: { text?: string };
        }
      | undefined;

    if (!serverContent) return events;

    if (serverContent.interrupted) {
      events.push({ type: 'interrupted' });
    }

    for (const p of serverContent.modelTurn?.parts ?? []) {
      if (p.inlineData?.mimeType?.startsWith('audio/pcm') && p.inlineData.data) {
        events.push({ type: 'audioChunk', base64Pcm24k: p.inlineData.data });
      }
      if (p.text && !p.thought) {
        events.push({ type: 'modelText', text: p.text });
      }
    }

    if (serverContent.outputTranscription?.text) {
      events.push({ type: 'outputTranscript', text: serverContent.outputTranscription.text });
    }
    if (serverContent.inputTranscription?.text) {
      events.push({ type: 'inputTranscript', text: serverContent.inputTranscription.text });
    }
    if (serverContent.turnComplete) {
      events.push({ type: 'turnComplete' });
    }

    return events;
  },
};

const CLIENT_TRANSPORTS: ReadonlyMap<string, LiveClientTransport> = new Map([
  ['gemini-live', geminiLiveClientTransport],
]);

export function getLiveClientTransport(mode: string): LiveClientTransport | null {
  return CLIENT_TRANSPORTS.get(mode) ?? null;
}
