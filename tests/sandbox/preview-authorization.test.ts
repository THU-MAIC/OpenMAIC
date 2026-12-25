import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import {
  issuePreviewGrant,
  previewAppOrigin,
  previewConfig,
  verifyPreviewGrant,
} from '@/lib/server/sandbox/preview';
import { setEmbeddedEndpoint, setListeningRuntime } from '@/lib/server/runtime-forward/endpoint';
beforeEach(() => {
  vi.stubEnv('OPENMAIC_SECRET_KEY', 'test-only-secret-'.repeat(3));
  vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'https://{id}.preview-example.net');
  vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://openmaic.example.com');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
const input = {
  ownerId: 'owner-a',
  environmentId: '12345678-1234-1234-1234-123456789012',
  port: 3000,
  epoch: 0,
};
describe('preview grants', () => {
  it('binds the grant to an isolated origin and refuses modification', () => {
    const u = new URL(issuePreviewGrant(input).url);
    const ticket = u.hash.slice(1);
    expect(verifyPreviewGrant(ticket, u.host)).toMatchObject(input);
    expect(() => verifyPreviewGrant(ticket, 'other.preview-example.net')).toThrow();
    expect(() => verifyPreviewGrant(ticket + 'x', u.host)).toThrow();
  });
  it('keeps one origin per environment/port/epoch and changes it after revocation', () => {
    const a = new URL(issuePreviewGrant(input).url);
    expect(new URL(issuePreviewGrant(input).url).origin).toBe(a.origin);
    expect(new URL(issuePreviewGrant({ ...input, epoch: 1 }).url).origin).not.toBe(a.origin);
    expect(new URL(issuePreviewGrant({ ...input, port: 3001 }).url).origin).not.toBe(a.origin);
  });
  it('accepts a fifteen-minute grant only within its signed lifetime', () => {
    vi.useFakeTimers();
    const now = Date.now();
    const { url, expiresAt } = issuePreviewGrant(input);
    const { hash, host } = new URL(url);
    const verify = () => verifyPreviewGrant(hash.slice(1), host);
    expect(expiresAt).toBe(now + 15 * 60_000);
    vi.setSystemTime(now - 1);
    expect(verify).toThrow();
    vi.setSystemTime(expiresAt - 1);
    expect(verify().expiresAt).toBe(expiresAt);
    vi.setSystemTime(expiresAt);
    expect(verify).toThrow();
  });
  it.each([
    'https://{id}.example.com',
    'http://{id}.preview-example.net',
    'https://{id}.preview-example.net/path',
  ])('refuses unsafe origin %s', (pattern) => {
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', pattern);
    expect(() => previewConfig()).toThrow();
  });
  it('allows a same-site preview domain only with the explicit opt-in', () => {
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'https://{id}.preview.example.com');
    expect(() => previewConfig()).toThrow();
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ALLOW_SAME_SITE', 'true');
    expect(previewConfig().pattern).toBe('https://{id}.preview.example.com');
    vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'http://{id}.preview.example.com');
    expect(() => previewConfig()).toThrow();
  });
  describe('the page a preview answers to', () => {
    const local = 'http://127.0.0.1:3000';
    beforeEach(() => {
      vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'http://{id}.localhost:3201');
      vi.stubEnv('OPENMAIC_APP_ORIGIN', local);
    });
    const open = (page?: string) => {
      const url = new URL(issuePreviewGrant({ ...input, appOrigin: page }).url);
      return {
        url,
        ticket: url.hash.slice(1),
        grant: verifyPreviewGrant(url.hash.slice(1), url.host),
      };
    };

    it.each([
      [local, 'http://localhost:3000'],
      ['http://localhost:3000', local],
    ])('is the other name of this computer: configured %s, opened %s', (configured, page) => {
      vi.stubEnv('OPENMAIC_APP_ORIGIN', configured);
      const first = open(page);
      expect(previewAppOrigin(first.grant.appOrigin)).toBe(page);
      // A renewal keeps both the page and the preview's own origin.
      const renewed = open(first.grant.appOrigin);
      expect(previewAppOrigin(renewed.grant.appOrigin)).toBe(page);
      expect(renewed.url.origin).toBe(first.url.origin);
      expect(open().url.origin).toBe(first.url.origin);
    });

    it.each([
      undefined,
      local,
      '',
      'null',
      'http://localhost:3001',
      'http://localhost',
      'https://localhost:3000',
      'http://app.localhost:3000',
      'http://localhost.example.net:3000',
      'http://192.168.1.5:3000',
      'https://openmaic.example.com',
    ])('stays the configured one for %s', (page) => {
      const { grant } = open(page);
      expect(grant).not.toHaveProperty('appOrigin');
      expect(previewAppOrigin(grant.appOrigin)).toBe(local);
    });

    it('never changes for a deployment with a domain of its own', () => {
      const { grant } = open('http://localhost:3000');
      vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://openmaic.example.com');
      // Not even for a grant issued before the domain was configured.
      expect(previewAppOrigin(grant.appOrigin)).toBe('https://openmaic.example.com');
      for (const page of ['https://localhost', 'http://localhost:3000', 'http://127.0.0.1:3000'])
        expect(open(page).grant).not.toHaveProperty('appOrigin');
    });

    it('cannot be changed in an issued grant', () => {
      const { url, ticket, grant } = open();
      const [, signature] = ticket.split('.');
      const payload = JSON.stringify({ ...grant, appOrigin: 'http://localhost:3000' });
      const changed = Buffer.from(payload).toString('base64url') + '.' + signature;
      expect(() => verifyPreviewGrant(changed, url.host)).toThrow('refused');
    });
  });
  describe('the address on a personal machine', () => {
    beforeEach(() => {
      vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', '');
      vi.stubEnv('OPENMAIC_APP_ORIGIN', 'http://127.0.0.1:3000');
    });
    afterEach(() => {
      setEmbeddedEndpoint(undefined);
      setListeningRuntime(undefined);
    });
    const listens = (port: number) => setListeningRuntime(`http://127.0.0.1:${port}`);

    it('names the port the Runtime listens on, also after it changed', () => {
      expect(() => previewConfig()).toThrow('not configured');
      listens(4100);
      const before = new URL(issuePreviewGrant(input).url);
      expect(before.host).toMatch(/^[0-9a-f-]{36}\.localhost:4100$/);
      listens(4200);
      const after = new URL(issuePreviewGrant(input).url);
      expect(after.host).toBe(before.hostname + ':4200');
      expect(verifyPreviewGrant(after.hash.slice(1), after.host)).toMatchObject(input);
      expect(() => verifyPreviewGrant(after.hash.slice(1), before.host)).toThrow('refused');
    });

    it('is the same in the web server that issues a preview', () => {
      setEmbeddedEndpoint({ url: 'http://127.0.0.1:4300', serviceKey: '' });
      expect(previewConfig().pattern).toBe('http://{id}.localhost:4300');
      vi.stubEnv('OPENMAIC_RUNTIME_MODE', 'external');
      vi.stubEnv('OPENMAIC_RUNTIME_URL', 'http://localhost:4400');
      vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', 's'.repeat(40));
      expect(previewConfig().pattern).toBe('http://{id}.localhost:4400');
    });

    it('leaves a configured address alone', () => {
      listens(4100);
      vi.stubEnv('OPENMAIC_SANDBOX_PREVIEW_ORIGIN', 'http://{id}.localhost:5000');
      expect(previewConfig().pattern).toBe('http://{id}.localhost:5000');
    });

    it('is not guessed for a deployment', () => {
      listens(4100);
      vi.stubEnv('OPENMAIC_APP_ORIGIN', 'https://openmaic.example.com');
      expect(() => previewConfig()).toThrow('not configured');
      vi.stubEnv('OPENMAIC_APP_ORIGIN', 'http://localhost:3000');
      setListeningRuntime('http://runtime:4000');
      expect(() => previewConfig()).toThrow('not configured');
    });
  });
});
