import { installInteractivePublisher } from '../../packages/@openmaic/generation/src/interactive-publisher.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { HostedInteractiveLibraries } from '../src/hosted-interactive-libraries.ts';
import { ChromiumPreviewRenderer } from '../src/preview-renderer.ts';
import { RenderCoordinator } from '../src/render-coordinator.ts';
import { Semaphore } from '../src/semaphore.ts';
import {
  createMemoryArtifactStore,
  createMemoryJobStore,
  succeedingExecutor,
} from './support/fakes.ts';

process.env.RENDER_SERVICE_NO_LISTEN = 'true';
const { createApp } = await import('../src/main.ts');

function renderApp(renderer) {
  const jobs = createMemoryJobStore();
  const { store: artifacts } = createMemoryArtifactStore();
  return createApp({
    jobs,
    artifacts,
    coordinator: new RenderCoordinator(succeedingExecutor, jobs, artifacts),
    extractionGate: new Semaphore(1),
    previewRenderer: renderer,
    interactiveRuntimeCheck: renderer?.checkInteractiveRuntime.bind(renderer),
    onEvent() {},
  });
}

const app = renderApp();
const actions = [
  { id: 'state', type: 'widget_setState', state: { ready: true } },
  { id: 'speech', type: 'speech', text: 'Look at the highlighted part.' },
  { id: 'first', type: 'widget_reveal', target: '#first' },
  { id: 'second', type: 'widget_reveal', target: '#second', content: 'The second part' },
];

function check(script, replay = []) {
  return checkHtml(app, `<!doctype html><script>${script}</script>`, replay);
}

function requestScene(app, endpoint, html, replay = []) {
  const payload = {
    version: 1,
    scene: {
      id: 'test-scene',
      stageId: 'test-stage',
      order: 1,
      title: 'Test scene',
      type: 'interactive',
      content: { type: 'interactive', html },
      actions: replay,
    },
    stage: { id: 'test-stage', name: 'Test stage' },
    viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
  };
  return app.request(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function checkHtml(app, html, replay = []) {
  const response = await requestScene(app, '/interactive-runtime-check', html, replay);
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result.errors;
}

const activity = '<main id="experiment"></main>';
const publish = '<script>publishState({summary:"Ready",state:{step:1}})</script>';
const authored = (body) => installInteractivePublisher('<!doctype html>' + body);
assert.deepEqual(await checkHtml(app, authored(activity + publish)), []);
assert.deepEqual(
  await checkHtml(app, authored('<script>const publishState=()=>{}</script>' + publish)),
  [],
);
assert.deepEqual(
  await checkHtml(
    app,
    authored(
      activity + '<script>setTimeout(()=>publishState({summary:"Ready",state:{}}),120)</script>',
    ),
  ),
  [],
);
assert.match((await checkHtml(app, authored(publish)))[0].message, /experiment/);
assert.match(
  (await checkHtml(app, authored(activity + activity + publish)))[0].message,
  /experiment/,
);
assert.match(
  (
    await checkHtml(
      app,
      authored(activity + publish + '<script>function publishState(){}</script>'),
    )
  )[0].message,
  /publishState is not defined/,
);
assert.match(
  (
    await checkHtml(
      app,
      authored(activity + '<script>onmessage=()=>publishState({summary:"later"})</script>'),
      actions.slice(0, 1),
    )
  )[0].message,
  /before student/,
);
assert.deepEqual(
  await checkHtml(
    app,
    authored(
      activity +
        publish +
        '<script>publishState(undefined);' +
        'if(document.querySelector("[data-maic-observation]")) throw Error("stale");' +
        'publishState({summary:"restored",state:{}})</script>',
    ),
  ),
  [],
);

assert.deepEqual(
  await check(`
    console.error('Console only');
    Promise.reject('Rejected during load');
    throw new ReferenceError('Missing setup');
  `),
  [
    { phase: 'load', message: 'ReferenceError: Missing setup' },
    { phase: 'load', message: 'Rejected during load' },
  ],
);
assert.deepEqual(
  await check(
    `
    let ready = false;
    let first = false;
    window.addEventListener('message', ({ data, source }) => {
      if (source !== parent) return;
      if (data.type === 'SET_WIDGET_STATE') ready = data.state.ready;
      if (data.type === 'REVEAL_ELEMENT' && data.target === '#first') first = ready;
      if (data.type === 'REVEAL_ELEMENT' && data.target === '#second' && first) {
        setTimeout(() => Promise.reject(new TypeError(data.content)), 15);
      }
    });
  `,
    actions,
  ),
  [
    {
      phase: 'action',
      actionIndex: 3,
      actionType: 'REVEAL_ELEMENT',
      message: 'TypeError: The second part',
    },
  ],
);
assert.deepEqual(
  await check(
    `
  console.error('Console only');
  Promise.reject(new Error('Handled')).catch(() => {});
  window.addEventListener('message', () => console.error('Console only during replay'));
`,
    actions,
  ),
  [],
);

const directory = await mkdtemp(join(tmpdir(), 'runtime-library-browser-'));
try {
  const classic = 'chart.js@4.4.8/dist';
  const modules = 'three@0.160.0/build';
  const katex = 'katex@0.16.38/dist';
  for (const assetDir of [classic, modules, `${katex}/contrib`]) {
    await mkdir(join(directory, assetDir), { recursive: true });
  }
  await writeFile(join(directory, classic, 'chart.umd.js'), 'globalThis.chartFixture = 17;');
  await writeFile(
    join(directory, modules, 'three.module.js'),
    'export { fixture } from "./dep.js";',
  );
  await writeFile(join(directory, modules, 'dep.js'), 'export const fixture = 23;');
  await writeFile(join(directory, katex, 'katex.min.css'), 'body { color: rgb(1, 2, 3); }');
  await writeFile(
    join(directory, katex, 'katex.min.js'),
    'window.katex = { render(tex, target) { target.textContent = tex; } };',
  );
  await writeFile(
    join(directory, katex, 'contrib/auto-render.min.js'),
    'window.renderMathInElement = () => {};',
  );

  const mirrorBase = 'https://assets.example.test/interactive';
  const withLibraries = renderApp(
    new ChromiumPreviewRenderer({
      interactiveLibraries: new HostedInteractiveLibraries(directory, mirrorBase),
    }),
  );
  assert.deepEqual(
    await checkHtml(
      withLibraries,
      `
      <!doctype html>
      <link rel="stylesheet" href="/vendor/interactive/${katex}/katex.min.css">
      <script src="/vendor/interactive/${classic}/chart.umd.js"></script>
      <script type="importmap">
        {"imports": {"three": "${mirrorBase}/${modules}/three.module.js"}}
      </script>
      <script type="module">
        import { fixture } from 'three';
        globalThis.moduleFixture = fixture;
      </script>
      <script>
        addEventListener('load', () => {
          if (globalThis.chartFixture !== 17) throw new Error('Classic script did not load');
          if (globalThis.moduleFixture !== 23) throw new Error('Module graph did not load');
          if (getComputedStyle(document.body).color !== 'rgb(1, 2, 3)') {
            throw new Error('Stylesheet did not load');
          }
        });
      </script>
      <body>Widget</body>
    `,
    ),
    [],
  );
  assert.deepEqual(
    await checkHtml(
      withLibraries,
      `<!doctype html><div id="math"></div><script>
        const target = document.getElementById('math');
        katex.render('x^2', target);
        if (target.textContent !== 'x^2') throw new Error('Hosted KaTeX did not render');
      </script>`,
    ),
    [],
  );
  assert.deepEqual(
    await checkHtml(
      withLibraries,
      `<!doctype html><script src="//unpkg.com/katex@0.16.9/dist/katex.min.js"></script><script>
        if (typeof window.katex?.render !== 'function') throw new Error('Hosted KaTeX did not load');
      </script>`,
    ),
    [],
  );

  const hostedHtml = `<!doctype html>
      <link rel="stylesheet" href="/vendor/interactive/${katex}/katex.min.css">
      <script src="/vendor/interactive/${katex}/katex.min.js"></script>
      <body><div id="formula"></div><script>
        const target = document.getElementById('formula');
        katex.render('x^2', target);
        if (target.textContent === 'x^2') {
          document.body.style.backgroundColor = getComputedStyle(document.body).color;
        }
      </script></body>`;
  // Compare actual PNG pixels to check that the stylesheet and script ran.
  const preview = await requestScene(withLibraries, '/preview', hostedHtml);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.deepEqual(firstPixel(Buffer.from(await preview.arrayBuffer())), [1, 2, 3]);

  const inlinePreview = await requestScene(
    withLibraries,
    '/preview',
    '<!doctype html><body style="background: rgb(23, 45, 67)">Inline preview</body>',
  );
  assert.equal(inlinePreview.status, 200);
  assert.deepEqual(firstPixel(Buffer.from(await inlinePreview.arrayBuffer())), [23, 45, 67]);

  const missingDirectory = renderApp(
    new ChromiumPreviewRenderer({
      interactiveLibraries: new HostedInteractiveLibraries(join(directory, 'missing')),
    }),
  );
  const missingPreview = await requestScene(missingDirectory, '/preview', hostedHtml);
  assert.equal(missingPreview.status, 200);
  assert.equal(missingPreview.headers.get('content-type'), 'image/png');
  assert.deepEqual(firstPixel(Buffer.from(await missingPreview.arrayBuffer())), [255, 255, 255]);

  assert.deepEqual(
    await checkHtml(
      missingDirectory,
      `
      <!doctype html><script src="/vendor/interactive/${classic}/chart.umd.js"></script>
    `,
    ),
    [{ phase: 'load', message: `Failed to load interactive library: ${classic}/chart.umd.js` }],
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

/** Read the first RGB pixel of a Chromium PNG. The first pixel has no filter neighbors. */
function firstPixel(png) {
  const chunks = [];
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      chunks.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  return [raw[1], raw[2], raw[3]];
}

console.log('Interactive runtime checks verified');
