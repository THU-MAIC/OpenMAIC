import 'server-only';
import { applicationLaunchCommand } from '../application-command';
import type { VerificationInputs } from './author';

// Runs only inside the offline sandbox. The standalone document uses the same URL and CSP
// as the preview gateway. Route the browser's requests to the real project on loopback.
export function previewCommand({ project, preview }: VerificationInputs, reference: boolean) {
  const app = project.application!;
  const runtime = project.coursePackage!.descriptor.runtime;
  const command = applicationLaunchCommand(app.argv, runtime.buildSources);
  const config = Buffer.from(JSON.stringify({ app, command, preview, reference })).toString(
    'base64',
  );
  return `python3 -I -B <<'OPENMAIC_PREVIEW'
import base64, http.client, json, pathlib, subprocess, sys, time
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

def exercise(browser):
    page = browser.new_page(service_workers='block')
    page.set_default_timeout(5000)
    page.route('**/*', serve)
    errors = []
    page.on('pageerror', lambda _: errors.append(True))
    page.goto(document)
    result = page.get_by_text(check['visible']).first
    if result.is_visible(): sys.exit(13)
    with page.expect_response(lambda r: r.url == origin + check['path'] and r.request.method == check['method']) as reply:
        for action in check['actions']:
            target = page.locator('css=' + action['selector'])
            if 'value' in action: target.fill(action['value'])
            else: target.click()
    response = reply.value
    if not response.ok: sys.exit(12)
    if 'body' in check and response.request.post_data_json != json.loads(check['body']): sys.exit(12)
    if (check['expected'] in response.text()) != config['reference']: sys.exit(12)
    if config['reference']: result.wait_for(state='visible')
    if errors or result.is_visible() != config['reference']: sys.exit(13)

try:
    from playwright.sync_api import sync_playwright
    session = sync_playwright().start()
    browser = session.chromium.launch(headless=True, timeout=8000)
except Exception:
    sys.exit(10)
server = subprocess.Popen(['/bin/sh', '-c', config['command']], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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
    server.kill()
    server.wait()
    browser.close()
    session.stop()
print('preview-ok')
OPENMAIC_PREVIEW
`;
}
