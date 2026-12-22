/**
 * An OpenAI-compatible chat endpoint that answers what a course generation
 * asks for: an outline (streamed), agent profiles, slides and their speech.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { startLoopback } from '../../helpers/loopback-servers';

const scene = (order: number, title: string) => ({
  id: `scene_${order}`,
  type: 'slide',
  title,
  description: `Explain ${title.toLowerCase()}`,
  keyPoints: ['One point', 'Another point'],
  order,
});

const agent = (name: string, role: string, color: string, priority: number) => ({
  name,
  role,
  persona: 'Patient and clear.',
  voiceDesign: { identity: role, gender: 'female', texture: 'warm', delivery: 'calm' },
  avatar: '/avatars/teacher.png',
  color,
  priority,
});

/** By the opening words of the system prompt a step sends. */
const ANSWERS: ReadonlyArray<readonly [RegExp, unknown]> = [
  [
    /Scene Outline Generator/,
    {
      languageDirective: 'Deliver the entire course in English.',
      courseTitle: 'Photosynthesis',
      outlines: [scene(1, 'Light'), scene(2, 'Leaves')],
    },
  ],
  [
    /Generate agent profiles/,
    {
      agents: [
        agent('Ada', 'teacher', '#3b82f6', 10),
        agent('Ben', 'assistant', '#10b981', 7),
        agent('Cleo', 'student', '#f59e0b', 5),
      ],
    },
  ],
  [
    /Slide Content Generator/,
    {
      background: { type: 'solid', color: '#ffffff' },
      elements: [
        {
          id: 'title_001',
          type: 'text',
          left: 60,
          top: 50,
          width: 880,
          height: 76,
          content: '<p style="font-size:32px;">Plants make sugar</p>',
          defaultFontName: '',
          defaultColor: '#333333',
        },
      ],
    },
  ],
  [/Slide Action Generator/, [{ type: 'text', content: 'Plants turn light into sugar.' }]],
];

export interface FakeModel {
  /** The endpoint's base URL, for `openmaic.yml`. */
  baseUrl: string;
  /** Requests it had no answer for. */
  unexpected: string[];
}

/** Closed by `closeLoopbackServers()`. `chunkDelayMs` spaces a streamed answer's chunks. */
export async function startFakeModel(chunkDelayMs = 0): Promise<FakeModel> {
  const unexpected: string[] = [];
  const server = await startLoopback((req, res, body) => void answer(req, res, body));

  async function answer(req: IncomingMessage, res: ServerResponse, body: Buffer) {
    const request = JSON.parse(body.toString('utf8') || '{}') as {
      stream?: boolean;
      messages?: Array<{ role: string; content: unknown }>;
    };
    const system = JSON.stringify(
      request.messages?.find((message) => message.role === 'system')?.content ?? '',
    );
    const match = ANSWERS.find(([prompt]) => prompt.test(system));
    if (!match) {
      unexpected.push(`${req.method} ${req.url} ${system.slice(0, 200)}`);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"unexpected request"}}');
      return;
    }
    const text = JSON.stringify(match[1]);
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    const common = { id: 'chatcmpl-1', created: 1, model: 'fake' };
    if (!request.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ...common,
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' },
          ],
          usage,
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({
          ...common,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage } : {}),
        })}\n\n`,
      );
    for (let at = 0; at < text.length; at += 40) {
      chunk({ role: 'assistant', content: text.slice(at, at + 40) });
      if (chunkDelayMs) await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
    }
    chunk({}, 'stop');
    res.end('data: [DONE]\n\n');
  }

  return { baseUrl: `${server.origin}/v1`, unexpected };
}
