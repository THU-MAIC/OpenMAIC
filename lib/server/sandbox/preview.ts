import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDomain } from 'tldts';
import { SandboxError, sandboxInvalid } from '@/lib/sandbox/errors';
import { PREVIEW_GRANT_TTL_MS } from '@/lib/sandbox/preview-policy';
import { localRuntimeUrl } from '@/lib/server/runtime-forward/endpoint';
import { isLoopbackAddress } from '@/runtime/server/config';

export interface PreviewGrant {
  ownerId: string;
  environmentId: string;
  port: number;
  epoch: number;
  id: string;
  expiresAt: number;
  /** The page that opened the preview, when that is not the configured application origin. */
  appOrigin?: string;
}
function unavailable(): never {
  throw new SandboxError('SANDBOX_PREVIEW_UNAVAILABLE', 503, 'Isolated preview is not configured.');
}
function secret(): string {
  const value = process.env.OPENMAIC_SECRET_KEY;
  if (!value || value.length < 32) return unavailable();
  return value;
}
export function previewTransport(): 'native' | 'sdk' {
  const mode = process.env.OPENMAIC_SANDBOX_PREVIEW_TRANSPORT?.trim() || 'native';
  if (mode !== 'native' && mode !== 'sdk') return unavailable();
  return mode;
}
const local = (host: string) =>
  host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1';
/** On a personal machine previews need no setting: browsers resolve *.localhost by themselves. */
function localPattern(app: URL): string | undefined {
  const runtime = local(app.hostname) ? localRuntimeUrl() : undefined;
  if (!runtime) return undefined;
  const { hostname, port } = new URL(runtime);
  return isLoopbackAddress(hostname) ? `http://{id}.localhost${port && `:${port}`}` : undefined;
}
export function previewConfig() {
  const transport = previewTransport();
  const appOrigin = process.env.OPENMAIC_APP_ORIGIN;
  if (!appOrigin) return unavailable();
  const app = new URL(appOrigin);
  const pattern = process.env.OPENMAIC_SANDBOX_PREVIEW_ORIGIN || localPattern(app);
  if (!pattern || pattern.split('{id}').length !== 2) return unavailable();
  const base = new URL(pattern.replace('{id}', '00000000-0000-4000-8000-000000000000'));
  // Explicit operator opt-in for deployments that can only serve previews under the
  // application's registrable domain. Same-origin previews remain refused.
  const allowSameSite = process.env.OPENMAIC_SANDBOX_PREVIEW_ALLOW_SAME_SITE?.trim() === 'true';
  if (
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash ||
    !base.hostname.startsWith('00000000-0000-4000-8000-000000000000.') ||
    (!['https:'].includes(base.protocol) && !(base.protocol === 'http:' && local(base.hostname))) ||
    base.origin === app.origin ||
    (!allowSameSite &&
      !local(base.hostname) &&
      getDomain(base.hostname) === getDomain(app.hostname))
  )
    return unavailable();
  secret();
  return { pattern, appOrigin: app.origin, transport };
}
const LOOPBACK_NAMES = ['localhost', '127.0.0.1'];
/**
 * The application origin a preview answers to: the configured one, or the page's own when
 * both are this computer under another name (`localhost` for `127.0.0.1`, or the reverse).
 */
export function previewAppOrigin(page?: string): string {
  const { appOrigin } = previewConfig();
  if (!page || !URL.canParse(page)) return appOrigin;
  const opened = new URL(page);
  const app = new URL(appOrigin);
  return LOOPBACK_NAMES.includes(app.hostname) &&
    LOOPBACK_NAMES.includes(opened.hostname) &&
    opened.protocol === app.protocol &&
    opened.port === app.port
    ? opened.origin
    : appOrigin;
}
function signature(text: string) {
  return createHmac('sha256', secret())
    .update('sandbox-preview-v1:' + text)
    .digest('base64url');
}
export function issuePreviewGrant({
  appOrigin: page,
  ...input
}: Omit<PreviewGrant, 'id' | 'expiresAt'>) {
  // Keep application cookies/storage across renewed access to the same environment/port.
  // Revocation changes epoch, so a new grant uses a new isolated origin.
  const h = createHmac('sha256', secret())
    .update('sandbox-preview-origin-v1:' + JSON.stringify(input))
    .digest('hex');
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
  const config = previewConfig();
  const appOrigin = previewAppOrigin(page);
  const grant = {
    ...input,
    id,
    expiresAt: Date.now() + PREVIEW_GRANT_TTL_MS,
    ...(appOrigin === config.appOrigin ? {} : { appOrigin }),
  };
  const payload = Buffer.from(JSON.stringify(grant)).toString('base64url');
  const ticket = payload + '.' + signature(payload);
  const origin = config.pattern.replace('{id}', grant.id);
  // Fragment keeps the bearer out of HTTP request logs and referrers. The preview shell exchanges it once per navigation for an HttpOnly cookie.
  return { url: origin + '/__openmaic_preview#' + ticket, expiresAt: grant.expiresAt };
}
export function verifyPreviewGrant(ticket: string, host: string): PreviewGrant {
  if (ticket.length > 4096) throw sandboxInvalid('Invalid preview ticket.');
  const [payload, sig, ...extra] = ticket.split('.');
  const expected = signature(payload ?? '');
  if (
    extra.length ||
    !sig ||
    sig.length !== expected.length ||
    !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
  )
    throw new SandboxError(
      'SANDBOX_PREVIEW_FORBIDDEN',
      403,
      'Preview access expired or was refused.',
    );
  let g: PreviewGrant;
  try {
    g = JSON.parse(Buffer.from(payload, 'base64url').toString());
  } catch {
    throw sandboxInvalid('Invalid preview ticket.');
  }
  if (
    !g ||
    !/^[0-9a-f-]{36}$/.test(g.id) ||
    typeof g.ownerId !== 'string' ||
    !Number.isSafeInteger(g.expiresAt) ||
    g.expiresAt <= Date.now() ||
    g.expiresAt > Date.now() + PREVIEW_GRANT_TTL_MS ||
    !Number.isInteger(g.port) ||
    g.port < 1024 ||
    g.port > 65535 ||
    g.port === 49983 ||
    !Number.isInteger(g.epoch) ||
    g.epoch < 0 ||
    (g.appOrigin !== undefined && typeof g.appOrigin !== 'string') ||
    new URL(previewConfig().pattern.replace('{id}', g.id)).host !== host
  )
    throw new SandboxError(
      'SANDBOX_PREVIEW_FORBIDDEN',
      403,
      'Preview access expired or was refused.',
    );
  return g;
}
/**
 * What the shell of a preview proves input with. The origin already binds
 * owner/environment/port/epoch. Tabs share its cookie, so a legitimate renewal must not
 * invalidate another shell's private capability.
 */
export function previewActivityKey(host: string): string {
  return createHmac('sha256', secret())
    .update('sandbox-preview-activity-v1:' + host)
    .digest('base64url');
}
