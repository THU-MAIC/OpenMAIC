import type { z } from 'zod';
import type { fields } from '@/lib/server/pbl-v3/generation/author';

type Example = { [K in keyof typeof fields]: z.infer<(typeof fields)[K]> };

export const guideRead = {
  role: 'toolResult' as const,
  toolName: 'read',
  toolCallId: 'guide',
  isError: false,
  timestamp: 1,
  content: [],
  details: { path: '/skills/stage-dsl/references/coding-project.md', lines: 12 },
};

export function pythonDraft(): Example {
  return {
    profile: 'python3',
    title: 'Staircase builder',
    intro: 'Estimate the number of blocks needed to build a staircase.',
    outcome: 'Enter the number of steps and see the total block count.',
    concepts: ['Accumulate a sequence', 'Handle the empty sum'],
    contract:
      'In blocks.py, count(n) sums rows of 1 through n blocks. Six steps require 21 blocks. Zero steps require none.',
    decision: {
      prompt: 'How would you compute the total?',
      tradeoff: 'Compare iteration with a closed formula.',
    },
    guidance: {
      discussion: 'Draw the blocks for three steps and count by row.',
      plan: 'Connect the proposed strategy to how the empty staircase is handled.',
      implementation: 'Trace count(n) in blocks.py from the row count to the displayed total.',
      recap: 'Compare the recorded strategy with the final code and the empty staircase result.',
    },
    quiz: [
      {
        q: 'How many blocks make three steps?',
        options: ['3', '6'],
        answer: 1,
        explain: '1 + 2 + 3 gives 6.',
      },
    ],
    starter: {
      'blocks.py': 'def count(n): return -1',
      'serve.py': `from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit
from blocks import count
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        text = str(count(int(parse_qs(url.query)['n'][0]))) if url.path == '/blocks' else 'ok'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(text.encode())
HTTPServer(('0.0.0.0', 8713), Handler).serve_forever()`,
      'steps.html': `<!doctype html><title>Steps</title><label>Steps <input id="steps" type="number" min="0"></label>
<button id="run">Count</button><output id="total"></output>
<script>
document.querySelector('#run').onclick = async () => {
  const n = document.querySelector('#steps').value;
  const response = await fetch('/blocks?n=' + encodeURIComponent(n));
  document.querySelector('#total').textContent = 'Blocks: ' + await response.text();
};
</script>`,
    },
    reference: { 'blocks.py': 'def count(n): return n * (n + 1) // 2' },
    negative: { 'blocks.py': 'def count(n): return n * n' },
    application: {
      entry: 'serve.py',
      frontendPath: 'steps.html',
      port: 8713,
      healthPath: '/ready',
    },
    preview: {
      method: 'GET',
      path: '/blocks?n=6',
      expected: '21',
      visible: 'Blocks: 21',
      actions: [{ selector: '#steps', value: '6' }, { selector: '#run' }],
    },
    check: 'from blocks import count\nprint(count(int(input())))',
    cases: [
      { label: 'Six rows', stdin: '6', stdout: '21\n' },
      { label: 'No rows', stdin: '0', stdout: '0\n' },
    ],
  };
}

export function javaDraft(): Example {
  return {
    profile: 'java',
    title: 'Period picker',
    intro: 'Tell a visitor which greeting fits an hour.',
    outcome: 'Choose a time and the card will greet you.',
    concepts: ['Compare an hour with the noon boundary'],
    contract:
      'src/Clock.java implements Clock.period(hour), returning AM for 0 to 11 and PM for 12 to 23.',
    decision: {
      prompt: 'How will you represent the two periods?',
      tradeoff: 'Compare a lookup table with a conditional.',
    },
    guidance: {
      discussion: 'Trace the change between morning and afternoon.',
      plan: 'Relate the chosen representation to the boundary.',
      implementation: 'Apply the boundary in Clock.period.',
      recap: 'Explain the result at noon in terms of the code.',
    },
    quiz: [
      {
        q: 'Which period contains noon?',
        options: ['AM', 'PM'],
        answer: 1,
        explain: 'Noon starts the second half.',
      },
    ],
    starter: {
      'src/Clock.java': 'public class Clock { public static String period(int h) { return "?"; } }',
      'src/App.java': `import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
public class App {
  public static void main(String[] args) throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress(8921), 0);
    server.createContext("/", e -> {
      String query = e.getRequestURI().getQuery();
      byte[] result = (query == null ? "ok" : Clock.period(Integer.parseInt(query))).getBytes();
      e.sendResponseHeaders(200, result.length);
      e.getResponseBody().write(result);
      e.close();
    });
    server.start();
  }
}`,
      'ui/times.html': `<!doctype html><title>Choose a time</title>
<button data-hour="8">Breakfast</button><button data-hour="12">Lunch</button><h1></h1>
<script>for (const b of document.querySelectorAll('button')) b.onclick = async () => {
  const response = await fetch('/period?' + b.dataset.hour);
  document.querySelector('h1').textContent = 'Welcome, ' + await response.text();
}</script>`,
    },
    application: { entry: 'App', frontendPath: 'ui/times.html', port: 8921, healthPath: '/ping' },
    preview: {
      method: 'GET',
      path: '/period?12',
      expected: 'PM',
      visible: 'Welcome, PM',
      actions: [{ selector: '[data-hour="12"]' }],
    },
    reference: {
      'src/Clock.java':
        'public class Clock { public static String period(int h) { return h < 12 ? "AM" : "PM"; } }',
    },
    negative: {
      'src/Clock.java':
        'public class Clock { public static String period(int h) { return h <= 12 ? "AM" : "PM"; } }',
    },
    check:
      'public class Check { public static void main(String[] args) { System.out.println(Clock.period(new java.util.Scanner(System.in).nextInt())); } }',
    cases: [
      { label: 'Morning', stdin: '8', stdout: 'AM\n' },
      { label: 'Noon', stdin: '12', stdout: 'PM\n' },
    ],
  };
}

/** Same observable contracts, different implementation decisions. */
export function alternative(profile: 'python3' | 'java') {
  const files: Record<string, string> =
    profile === 'python3'
      ? { 'blocks.py': 'def count(n): return sum(range(1, n + 1))' }
      : {
          'src/Clock.java':
            'public class Clock { public static String period(int h) { return new String[]{"AM", "PM"}[h / 12]; } }',
        };
  return { id: 'second', method: profile === 'python3' ? 'Accumulate' : 'Lookup', files };
}

/** Exercise stable author IDs and behavior bindings in the actual compilation path. */
export function authorSource(draft = pythonDraft(), includeAlternative = true) {
  const {
    profile,
    outcome,
    cases,
    title,
    intro,
    concepts,
    contract,
    decision,
    guidance,
    quiz,
    starter,
    application,
    reference,
    negative,
    check,
    preview,
  } = draft;
  const java = profile === 'java';
  const behaviorId = java ? 'period' : 'count';
  return {
    formatVersion: 1 as const,
    design: {
      profile,
      outcome,
      behaviors: [
        {
          id: behaviorId,
          learnerTask: java ? 'Identify the period of the day' : 'Compute a sum',
          preview: java
            ? 'Select an hour to display AM or PM'
            : 'Enter steps and display total blocks',
          acceptance: [java ? 'Noon is PM.' : 'Handle the empty sum.'],
          cases,
        },
      ],
    },
    lesson: {
      title,
      intro,
      concepts,
      milestones: [
        {
          id: java ? 'clock' : 'steps',
          behaviorIds: [behaviorId],
          contract,
          decisions: [{ id: 'method', ...decision }],
          guidance,
          quiz,
        },
      ],
    },
    application: { starter, application },
    assessment: {
      checks: [
        {
          behaviorId,
          references: [
            {
              id: java ? 'branch' : 'formula',
              method: java ? 'Compare' : 'Closed form',
              files: reference,
            },
            ...(includeAlternative ? [alternative(profile)] : []),
          ],
          negative,
          check,
          failsCase: java ? 2 : 1,
        },
      ],
    },
    preview: { checks: [{ behaviorId, ...preview }] },
  };
}
