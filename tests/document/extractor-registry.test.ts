import { describe, expect, it } from 'vitest';

import {
  getDocumentExtractorProvider,
  getDocumentExtractorProviders,
  getMediaExtractorProviders,
  selectDocumentExtractorProvider,
} from '@/lib/document';
import {
  getDocumentExtractorManifestEntries,
  getDocumentExtractorManifestEntry,
  getMediaExtractorManifestEntries,
} from '@/lib/document/extractors/manifest';
import { PROVIDER_SUPPORTED_MIME_TYPES } from '@/lib/document/mime';

describe('document extractor registry', () => {
  it('declares a non-empty version on every registered document and media provider', () => {
    const providers = [...getDocumentExtractorProviders(), ...getMediaExtractorProviders()];

    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      expect(provider.version, `provider ${provider.id} must declare a version`).toBeTruthy();
    }
  });
  it('exposes existing PDF providers through the document extractor boundary', () => {
    const providers = getDocumentExtractorProviders();

    expect(providers.map((provider) => provider.id)).toEqual([
      'plain-text',
      'local-pptx',
      'unpdf',
      'mineru',
      'mineru-cloud',
      'alidocmind',
      'minicpm-ocr',
      'deepseek-ocr',
      'olive-document',
    ]);
    expect(providers.every((provider) => provider.supportedMimeTypes)).toBe(true);
    expect(
      providers
        .filter((provider) => provider.id !== 'plain-text' && provider.id !== 'local-pptx')
        .every((provider) => provider.supportedMimeTypes.includes('application/pdf')),
    ).toBe(true);
  });

  it('marks the parsing services a deployment configures, not the local extractors', () => {
    const providers = getDocumentExtractorProviders();

    expect(
      providers
        .filter((provider) => !provider.requiresServiceConfig)
        .map((provider) => provider.id),
    ).toEqual(['plain-text', 'local-pptx', 'unpdf']);
    for (const provider of providers) {
      expect(provider.requiresServiceConfig, `provider ${provider.id}`).toBe(
        getDocumentExtractorManifestEntry(provider.id)?.requiresServiceConfig,
      );
    }
  });

  it('exposes a local plain-text extractor for TXT and Markdown', () => {
    const plainText = getDocumentExtractorProvider('plain-text');

    expect(plainText).toBeDefined();
    expect(plainText?.supportedMimeTypes).toEqual([
      'text/plain',
      'text/markdown',
      'text/x-markdown',
    ]);
    expect(plainText?.capabilities).toMatchObject({
      text: true,
      images: false,
      tables: false,
      formulas: false,
      layout: false,
      ocr: false,
      async: false,
    });
  });

  it('declares MinerU capabilities and supported course material formats', () => {
    const mineru = getDocumentExtractorProvider('mineru');
    const mineruCloud = getDocumentExtractorProvider('mineru-cloud');

    expect(mineru).toBeDefined();
    expect(mineru?.displayName).toBe('MinerU');
    // Self-host MinerU (v3.1+): pdf + modern Office (docx/pptx/xlsx) + images.
    // No legacy OLE (.doc/.ppt/.xls) — those are cloud-only.
    expect(mineru?.supportedMimeTypes).toEqual([
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
      'image/bmp',
      'image/jp2',
    ]);
    expect(mineru?.capabilities).toMatchObject({
      text: true,
      images: true,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: false,
    });
    expect(mineruCloud).toBeDefined();
    // Cloud adds legacy OLE formats on top of self-host list.
    expect(mineruCloud?.supportedMimeTypes).toEqual([
      ...(mineru?.supportedMimeTypes ?? []),
      'application/msword',
      'application/vnd.ms-powerpoint',
      'application/vnd.ms-excel',
    ]);
    expect(mineruCloud?.capabilities).toMatchObject({
      text: true,
      images: true,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: true,
    });
  });

  it('selects a preferred provider only when it supports the requested MIME type', () => {
    expect(
      selectDocumentExtractorProvider({
        mimeType: 'application/pdf',
        preferredProviderId: 'mineru-cloud',
      }).id,
    ).toBe('mineru-cloud');

    expect(
      selectDocumentExtractorProvider({
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        preferredProviderId: 'mineru',
      }).id,
    ).toBe('mineru');

    expect(() =>
      selectDocumentExtractorProvider({
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        preferredProviderId: 'unpdf',
      }),
    ).toThrow(/does not support MIME type/);
  });

  it('can select by required capabilities', () => {
    expect(
      selectDocumentExtractorProvider({
        mimeType: 'application/pdf',
        requiredCapabilities: { tables: true, formulas: true },
      }).id,
    ).toBe('mineru');

    expect(() =>
      selectDocumentExtractorProvider({
        mimeType: 'application/pdf',
        preferredProviderId: 'unpdf',
        requiredCapabilities: { tables: true },
      }),
    ).toThrow(/requested capabilities/);
  });

  it('returns a clear error when no provider supports the MIME type', () => {
    expect(() =>
      selectDocumentExtractorProvider({
        mimeType: 'application/x-shockwave-flash',
      }),
    ).toThrow(/No document extractor supports MIME type/);
  });

  it('prefers local PPTX for text and still matches remote extractors by capability or id', () => {
    expect(
      selectDocumentExtractorProvider({
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        requiredCapabilities: { text: true },
      }).id,
    ).toBe('local-pptx');

    expect(
      selectDocumentExtractorProvider({
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        requiredCapabilities: { ocr: true },
      }).id,
    ).toBe('mineru');

    expect(
      selectDocumentExtractorProvider({
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        preferredProviderId: 'mineru-cloud',
        requiredCapabilities: { text: true },
      }).id,
    ).toBe('mineru-cloud');
  });

  it('can capability-match text course material locally', () => {
    expect(
      selectDocumentExtractorProvider({
        mimeType: 'text/markdown',
        requiredCapabilities: { text: true },
      }).id,
    ).toBe('plain-text');
  });

  it('keeps PROVIDER_SUPPORTED_MIME_TYPES in sync with the extractor registry', () => {
    // Drift guard: mime.ts (client-safe, drives the upload UI) and the registry
    // (server-side extractors) must advertise the same MIME lists per provider.
    for (const provider of getDocumentExtractorProviders()) {
      expect(PROVIDER_SUPPORTED_MIME_TYPES[provider.id]).toEqual(provider.supportedMimeTypes);
    }
  });

  it('exposes AliDocMind with pdf/office/image support and async OCR capability', () => {
    const alidocmind = getDocumentExtractorProvider('alidocmind');
    expect(alidocmind).toBeDefined();
    expect(alidocmind?.displayName).toBe('AliDocMind');
    expect(alidocmind?.supportedMimeTypes).toContain('application/pdf');
    expect(alidocmind?.supportedMimeTypes).toContain('image/png');
    // Official image contract is JPG/JPEG/PNG/BMP/GIF — no WebP or JP2 (those
    // are MinerU-only). Guards against re-advertising unsupported formats.
    expect(alidocmind?.supportedMimeTypes).not.toContain('image/webp');
    expect(alidocmind?.supportedMimeTypes).not.toContain('image/jp2');
    expect(alidocmind?.capabilities).toMatchObject({
      text: true,
      tables: true,
      formulas: true,
      ocr: true,
      async: true,
    });
  });

  it('exposes MiniCPM-OCR for PDFs and images with async OCR capability', () => {
    const minicpm = getDocumentExtractorProvider('minicpm-ocr');
    expect(minicpm).toBeDefined();
    expect(minicpm?.displayName).toBe('MiniCPM-OCR');
    expect(minicpm?.supportedMimeTypes).toEqual([
      'application/pdf',
      'image/png',
      'image/jpeg',
      'image/bmp',
      'image/webp',
    ]);
    expect(minicpm?.capabilities).toMatchObject({
      text: true,
      images: false,
      tables: true,
      formulas: true,
      layout: true,
      ocr: true,
      async: true,
    });
    expect(minicpm?.requiresServiceConfig).toBe(true);
  });

  it('keeps the client-safe manifest in exact sync with both registries (RFC #1153 part 1)', () => {
    // The derivation cache resolves the expected extractor client-side from
    // the browser-safe manifest (`lib/document/extractors/manifest.ts`) so the
    // provider implementations (and their server-only dependency chains) never
    // enter the client bundle. The implementations spread their manifest
    // entries, so drift is impossible by construction — this test pins BOTH
    // directions anyway: every registered provider has an exact manifest
    // entry, and the manifest declares no orphan entries. Document and media
    // are compared per-domain because `alidocmind` legitimately exists in both
    // registries at the same version.
    interface IdentityFields {
      id: string;
      displayName: string;
      version: string;
      supportedMimeTypes: readonly string[];
      capabilities: unknown;
    }
    const expectExactSync = (
      providers: IdentityFields[],
      manifest: IdentityFields[],
      domain: string,
    ) => {
      const manifestById = new Map(manifest.map((entry) => [entry.id, entry]));
      for (const provider of providers) {
        const entry = manifestById.get(provider.id);
        expect(
          entry,
          `[${domain}] manifest must declare an entry for registered provider ${provider.id}`,
        ).toBeDefined();
        expect(
          {
            id: entry!.id,
            displayName: entry!.displayName,
            version: entry!.version,
            supportedMimeTypes: entry!.supportedMimeTypes,
            capabilities: entry!.capabilities,
          },
          `[${domain}] manifest entry for ${provider.id} must match the registered provider exactly`,
        ).toEqual({
          id: provider.id,
          displayName: provider.displayName,
          version: provider.version,
          supportedMimeTypes: provider.supportedMimeTypes,
          capabilities: provider.capabilities,
        });
      }
      const registeredIds = new Set(providers.map((provider) => provider.id));
      for (const entry of manifest) {
        expect(
          registeredIds.has(entry.id),
          `[${domain}] manifest entry ${entry.id} must be backed by a registered provider (no orphans)`,
        ).toBe(true);
      }
    };

    expectExactSync(
      getDocumentExtractorProviders(),
      getDocumentExtractorManifestEntries(),
      'document',
    );
    expectExactSync(getMediaExtractorProviders(), getMediaExtractorManifestEntries(), 'media');
  });
});
