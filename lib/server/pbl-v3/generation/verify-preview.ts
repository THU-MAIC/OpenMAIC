import 'server-only';
import { applicationLaunchCommand } from '../application-command';
import type { VerificationInputs } from './author';
import { PROJECT_COMPLETION_TOKENS } from './model-client';

// Two JPEGs including base64 expansion fit a 256 KiB tool result.
const MAX_IMAGE_BYTES = 80 * 1024;
const viewport = { width: 1280, height: 720 };
export type ProjectPreviewImage = { type: 'image'; mimeType: 'image/jpeg'; data: string };

/** The sandbox is untrusted. Accept only the two viewport-sized JPEGs and strip
 * metadata and trailing bytes. No logs, command payloads or file paths escape. */
export async function previewImages(input: string): Promise<ProjectPreviewImage[] | undefined> {
  if (input.length > 256 * 1024) return;
  const parts = input.split('\n');
  if (parts.length !== 2) return;
  try {
    const { default: sharp } = await import('sharp');
    const images: ProjectPreviewImage[] = [];
    for (const data of parts) {
      const bytes = Buffer.from(data, 'base64');
      if (
        bytes.length > MAX_IMAGE_BYTES ||
        !data.startsWith('/9j/') ||
        data !== bytes.toString('base64')
      )
        return;
      const image = sharp(bytes, { limitInputPixels: viewport.width * viewport.height });
      const { format, width, height } = await image.metadata();
      if (format !== 'jpeg' || width !== viewport.width || height !== viewport.height) return;
      const jpeg = await image.jpeg({ quality: 65 }).toBuffer();
      if (jpeg.length > MAX_IMAGE_BYTES) return;
      images.push({ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') });
    }
    return images;
  } catch {
    // Visual feedback is optional and never contributes to the verification verdict.
    return;
  }
}

// Only opted-in projects receive a unique loopback endpoint. Match the model
// request to independent evidence from the controls and primary response.
// The reply must make it all the way back into the UI.
const modelProbe = String.raw`import re, secrets, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

endpoint = '/' + secrets.token_hex(24) + '/v1'
marker = secrets.token_hex(16)
assist = origin + '/api/assist'
requests, calls = [], []
active = False

def serve_model(route):
    if route.request.url != assist: return serve(route)
    requests.append(route.request)
    if not active or len(requests) > 2:
        return route.fulfill(status=409, json={'error':'unexpected request'})
    if len(requests) == 1:
        return route.fulfill(status=503, json={'error':'temporarily unavailable'})
    try:
        return serve(route)
    except Exception:
        return route.abort()

class Model(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def do_POST(self):
        calls.append(None)
        try:
            length = int(self.headers.get('Content-Length', 0))
            if (self.path != endpoint + '/chat/completions' or not 0 < length <= 65536
                    or self.headers.get_content_type() != 'application/json'
                    or len(requests) != 2 or len(calls) != 1):
                return self.send_error(400)
            body = json.loads(self.rfile.read(length))
            system, user = body['messages']
            if (body['model'] != 'project' or body['stream'] is not False or body['max_tokens'] != ${PROJECT_COMPLETION_TOKENS}
                    or system['role'] != 'system' or not system['content'].strip() or user['role'] != 'user'):
                return self.send_error(400)
            calls[0] = json.loads(user['content'])
        except (AttributeError, KeyError, ValueError, TypeError):
            return self.send_error(400)
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps({'choices':[{'message':{'role':'assistant','content':marker}}]}).encode())

def includes_input(question, value):
    if not value: return False
    # A numeric entry must match a whole number in the task.
    if re.fullmatch(r'[+-]?\d+(?:[.,]\d+)?', value):
        return re.search(r'(?<![\d.])' + re.escape(value) + r'(?!\d|[.,]\d)', question)
    return value in question

def verify_model(page, errors, primary, inputs):
    global active
    try:
        if requests or calls: sys.exit(14)
        if not config['reference']: return
        # Do not use either assist request as the source of truth. The
        # application owns its business fields and projects the outcome
        # it renders into a single string, even for randomized results.
        outcome = primary.text().strip()
        if outcome.startswith('{'): outcome = json.loads(outcome)['result']
        if not isinstance(outcome, str) or not outcome.strip() or not inputs: sys.exit(14)
        button = page.locator('#project-ai')
        button.click(trial=True)
        if requests or calls: sys.exit(14)
        # Model access is optional during study. A denied request must not
        # discard the user's work or trigger an automatic second attempt.
        before = page.locator('body').inner_text()
        def rendered():
            return ' '.join(outcome.split()) in ' '.join(page.locator('body').inner_text().split())
        if not rendered(): sys.exit(14)
        with page.expect_response(assist) as failed:
            active = True
            button.click()
        active = False
        if failed.value.status != 503: sys.exit(14)
        button.click(trial=True)
        page.wait_for_function('text => document.body.innerText !== text', arg=before)
        if len(requests) != 1 or calls or errors or not rendered(): sys.exit(14)
        expected = requests[0].post_data_json
        if (expected['result'] != outcome
                or not all(includes_input(expected['question'], value) for value in inputs)):
            sys.exit(14)
        with page.expect_request(assist) as pending:
            active = True
            button.click()
        req = pending.value
        data = req.post_data_json
        if (req.method != 'POST' or req.headers.get('content-type','').split(';')[0].strip().lower() != 'application/json'
                or set(data) != {'question','result'}
                or not all(isinstance(v, str) and v.strip() for v in data.values())):
            sys.exit(14)
        response = req.response()
        if not response or not response.ok or response.json()['answer'] != marker: sys.exit(14)
        answer = page.locator('#project-answer').filter(has_text=marker)
        answer.wait_for(state='visible')
        if (marker not in answer.inner_text() or errors or len(requests) != 2
                or expected != data or calls != [data]):
            sys.exit(14)
    except Exception:
        sys.exit(14)

mock = ThreadingHTTPServer(('127.0.0.1', 0), Model)
threading.Thread(target=mock.serve_forever, args=(.05,), daemon=True).start()
env.update(OPENAI_API_KEY=secrets.token_hex(24), OPENAI_MODEL='project',
           OPENAI_BASE_URL='http://127.0.0.1:%d%s' % (mock.server_port, endpoint))
`;

// Runs only inside the offline sandbox. The standalone document uses the same URL and CSP
// as the preview gateway. Route the browser's requests to the real project on loopback.
export function previewCommand(
  { project, preview }: VerificationInputs,
  reference: boolean,
  screenshotFile?: string,
  model = false,
) {
  const app = project.application!;
  const runtime = project.coursePackage!.descriptor.runtime;
  const command = applicationLaunchCommand(app.argv, runtime.buildSources);
  const config = Buffer.from(
    JSON.stringify({
      app,
      command,
      preview,
      reference,
      screenshotFile: reference && screenshotFile,
      viewport,
    }),
  ).toString('base64');
  return `python3 -I -B <<'OPENMAIC_PREVIEW'
import base64, http.client, json, os, pathlib, signal, subprocess, sys, tempfile, time
config = json.loads(base64.b64decode('${config}'))
app, check = config['app'], config['preview']
origin = 'https://project.invalid'
backend = 'http://127.0.0.1:' + str(app['port'])
document = origin + '/?__openmaic_document=1'
html = pathlib.Path(app['frontendPath']).read_bytes()
policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'"
def serve(route):
    req = route.request
    if req.url == document and req.method == 'GET':
        return route.fulfill(body=html, content_type='text/html; charset=utf-8', headers={'content-security-policy':policy})
    if not req.url.startswith(origin + '/'):
        return route.abort()
    response = route.fetch(url=backend + req.url[len(origin):], max_redirects=0, timeout=4000)
    route.fulfill(response=response)

def capture(page):
    if not config.get('screenshotFile'): return
    try:
        for quality in (65, 35):
            jpeg = page.screenshot(type='jpeg', quality=quality, timeout=1000)
            if len(jpeg) <= ${MAX_IMAGE_BYTES}: return base64.b64encode(jpeg).decode('ascii')
    except Exception:
        pass

def exercise(browser):
    page = browser.new_page(service_workers='block', viewport=config['viewport'])
    page.set_default_timeout(5000)
    page.route('**/*', ${model ? 'serve_model' : 'serve'})
    errors = []
    page.on('pageerror', lambda _: errors.append(True))
    page.goto(document)
    result = page.get_by_text(check['visible']).first
    if result.is_visible(): sys.exit(13)
    before = capture(page)
    def submit():
        inputs, choices = [], []
        for action in check['actions'][:-1]:
            target = page.locator('css=' + action['selector'])
            if 'value' not in action:
${model ? '                choices.append(target.inner_text().strip())' : ''}
                target.click()
            elif target.evaluate("el => el.tagName === 'SELECT'"):
                target.select_option(value=action['value'])
${model ? "                choices.append(target.locator('option:checked').inner_text().strip())" : ''}
            else:
                target.fill(action['value'])
${model ? '                inputs.append(target.input_value().strip())' : ''}
        # A request from setup or a result visible before the final click is not evidence.
        if result.is_visible(): sys.exit(13)
        button = page.locator('css=' + check['actions'][-1]['selector'])
${model ? '        inputs = list(filter(bool, inputs)) or list(filter(bool, choices)) or [button.inner_text().strip()]' : ''}
        # A missing selector or a different request may be a bad demo.
        # A successful click without any request points to a broken handler.
        sent, clicked = [], False
        def observe(req):
            if req.resource_type in ('fetch', 'xhr'): sent.append(True)
        page.on('request', observe)
        try:
            with page.expect_request(lambda r: r.url == origin + check['path'] and r.method == check['method']) as request:
                button.click()
                clicked = True
        except BrowserTimeout:
            sys.exit(16 if errors or (clicked and not sent) else 13)
        finally:
            page.remove_listener('request', observe)
        return request.value.response(), inputs
    response, inputs = submit()
    # Only the primary application request reaches this point. The model
    # probe exercises its own denial and retry separately.
    if response is None: sys.exit(12)
    if 500 <= response.status < 600: sys.exit(17)
    if not response.ok: sys.exit(12)
    if 'body' in check and response.request.post_data_json != json.loads(check['body']):
        # Distinguish an incorrect demo from an application sending random input.
        # Never accept either mismatch as evidence.
        page.goto(document)
        repeated, _ = submit()
        if repeated and repeated.request.post_data_json != response.request.post_data_json: sys.exit(15)
        sys.exit(18)
    if (check['expected'] in response.text()) != config['reference']: sys.exit(19)
    if config['reference']:
        try: result.wait_for(state='visible')
        except BrowserTimeout: sys.exit(16 if errors else 13)
${model ? '    if requests or calls: sys.exit(14)' : ''}
    if errors: sys.exit(16)
    if result.is_visible() != config['reference']: sys.exit(13)
    if before:
        after = capture(page)
        if after:
            try:
                with open(os.path.basename(config['screenshotFile']), 'x', encoding='ascii') as output:
                    output.write(before + '\\n' + after)
            except OSError:
                pass
${model ? '    verify_model(page, errors, response, inputs)' : ''}

try:
    from playwright.sync_api import sync_playwright, TimeoutError as BrowserTimeout
    session = sync_playwright().start()
    browser = session.chromium.launch(headless=True, timeout=8000)
except Exception:
    sys.exit(10)
# A server and any children it starts belong to this one implementation.
scratch = tempfile.TemporaryDirectory()
env = {**os.environ, 'TMPDIR': scratch.name}
${model ? modelProbe : ''}
server = subprocess.Popen(['/bin/sh', '-c', config['command']], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    env=env, start_new_session=True)
try:
    deadline = time.monotonic() + 12
    while server.poll() is None and time.monotonic() < deadline:
        connection = http.client.HTTPConnection('127.0.0.1', app['port'], timeout=1)
        try:
            connection.request('GET', app['healthPath'])
            if connection.getresponse().status == 200: break
        except (OSError, http.client.HTTPException): pass
        finally: connection.close()
        time.sleep(.15)
    else: sys.exit(11)
    # Native ingress connects from outside the sandbox. A loopback-only
    # listener passes the local probe but cannot serve a browser via that route.
    if sys.platform.startswith('linux'):
        def wildcard_listener():
            for filename in ('/proc/net/tcp', '/proc/net/tcp6'):
                table = pathlib.Path(filename)
                if not table.exists(): continue
                for row in table.read_text().splitlines()[1:]:
                    fields = row.split()
                    address, port = fields[1].split(':')
                    if fields[3] == '0A' and int(address,16) == 0 and int(port,16) == app['port']:
                        return True
            return False
        if not wildcard_listener(): sys.exit(11)
    exercise(browser)
    if server.poll() is not None: sys.exit(11)
finally:
    try: os.killpg(server.pid, signal.SIGKILL)
    except ProcessLookupError: pass
    server.wait()
${model ? '    mock.shutdown(); mock.server_close()' : ''}
    scratch.cleanup()
    browser.close()
    session.stop()
print('preview-ok')
OPENMAIC_PREVIEW
`;
}
