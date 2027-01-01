/**
 * PDF Provider Constants
 * Separated from pdf-providers.ts to avoid importing sharp in client components
 */

import { OLIVE_API_BASE_URL } from '@/lib/config/olive';
import type { PDFProviderId, PDFProviderConfig } from './types';

export const MINERU_CLOUD_DEFAULT_BASE = 'https://mineru.net/api/v4';
export const ALIDOCMIND_DEFAULT_BASE = 'https://docmind-api.cn-hangzhou.aliyuncs.com';
/**
 * The hosted MiniCPM-OCR document parsing API. A self-hosted MiniCPM-OCR web
 * demo serves the same job routes under `/api`, so the base URL stays
 * configurable (`PDF_MINICPM_OCR_BASE_URL` or openmaic.yml `baseUrl`).
 */
export const MINICPM_OCR_DEFAULT_BASE = 'https://api.modelbest.cn/v1';
/** The DeepSeek API root; OCR is served at `/tools/ocr` under it. */
export const DEEPSEEK_OCR_DEFAULT_BASE = 'https://api.deepseek.com/v1';

/**
 * PDF Provider Registry
 */
export const PDF_PROVIDERS: Record<PDFProviderId, PDFProviderConfig> = {
  unpdf: {
    id: 'unpdf',
    name: 'unpdf',
    nameKey: 'settings.modelServices.builtIn',
    requiresApiKey: false,
    icon: '/logos/unpdf.svg',
    features: ['text', 'images', 'metadata'],
    legacyEnv: { prefix: 'PDF_UNPDF' },
  },

  mineru: {
    id: 'mineru',
    name: 'MinerU',
    requiresApiKey: false,
    icon: '/logos/mineru.png',
    features: ['text', 'images', 'tables', 'formulas', 'layout-analysis'],
    legacyEnv: { prefix: 'PDF_MINERU' },
  },

  'mineru-cloud': {
    id: 'mineru-cloud',
    name: 'MinerU (Cloud)',
    requiresApiKey: true,
    icon: '/logos/mineru.png',
    features: ['text', 'images', 'tables', 'formulas', 'layout-analysis'],
    displayEndpoint: `${MINERU_CLOUD_DEFAULT_BASE}/file-urls/batch`,
    legacyEnv: { prefix: 'PDF_MINERU_CLOUD', baseUrlOptional: true },
  },

  alidocmind: {
    id: 'alidocmind',
    name: 'AliDocMind',
    requiresApiKey: true,
    requiresCredentials: true,
    icon: '/logos/aliyun.svg',
    features: ['text', 'images', 'tables', 'formulas', 'layout-analysis', 'ocr'],
  },

  'minicpm-ocr': {
    id: 'minicpm-ocr',
    name: 'MiniCPM-OCR',
    requiresApiKey: true,
    baseUrl: MINICPM_OCR_DEFAULT_BASE,
    icon: '/logos/minicpm-ocr.png',
    features: ['text', 'tables', 'formulas', 'layout-analysis', 'ocr'],
    displayEndpoint: `${MINICPM_OCR_DEFAULT_BASE}/document-parse/jobs`,
    // The hosted API needs a key; a self-hosted web demo usually does not.
    apiKeyOptionalWithBaseUrl: true,
    legacyEnv: { prefix: 'PDF_MINICPM_OCR', baseUrlOptional: true, keyless: true },
  },

  'deepseek-ocr': {
    id: 'deepseek-ocr',
    name: 'DeepSeek OCR',
    requiresApiKey: true,
    icon: '/logos/deepseek.svg',
    features: ['text', 'images', 'tables', 'formulas', 'layout-analysis', 'ocr'],
    displayEndpoint: `${DEEPSEEK_OCR_DEFAULT_BASE}/tools/ocr`,
    legacyEnv: { prefix: 'PDF_DEEPSEEK_OCR', baseUrlOptional: true },
  },

  'olive-document': {
    id: 'olive-document',
    name: 'Olive',
    requiresApiKey: true,
    baseUrl: OLIVE_API_BASE_URL,
    icon: '/logos/olive.svg',
    features: ['text', 'images', 'tables', 'formulas', 'layout-analysis', 'ocr'],
  },
};

/**
 * Get all available PDF providers
 */
export function getAllPDFProviders(): PDFProviderConfig[] {
  return Object.values(PDF_PROVIDERS);
}

/** What a document parser is called in the interface. */
export function pdfProviderName(providerId: string, t: (key: string) => string): string {
  const provider = Object.hasOwn(PDF_PROVIDERS, providerId)
    ? PDF_PROVIDERS[providerId as PDFProviderId]
    : undefined;
  return provider?.nameKey ? t(provider.nameKey) : (provider?.name ?? providerId);
}

/** The same, as the subject of a sentence. */
export function pdfParserName(providerId: string, t: (key: string) => string): string {
  return Object.hasOwn(PDF_PROVIDERS, providerId) &&
    PDF_PROVIDERS[providerId as PDFProviderId].nameKey
    ? t('upload.builtInParser')
    : pdfProviderName(providerId, t);
}

/**
 * Get PDF provider by ID
 */
export function getPDFProvider(providerId: PDFProviderId): PDFProviderConfig | undefined {
  return PDF_PROVIDERS[providerId];
}
