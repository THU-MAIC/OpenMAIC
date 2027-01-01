'use client';

import { useI18n } from '@/lib/hooks/use-i18n';
import { PDF_PROVIDERS } from '@/lib/pdf/constants';
import type { PDFProviderId } from '@/lib/pdf/types';
import { getFormatLabelsForProviders } from '@/lib/document/mime';
import type { ServicePanelProps } from './server-settings';
import { SettingsGroup, SettingsRow } from './settings-layout';

/**
 * Get display label for feature
 */
function getFeatureLabel(feature: string, t: (key: string) => string): string {
  const labels: Record<string, string> = {
    text: t('settings.featureText'),
    images: t('settings.featureImages'),
    tables: t('settings.featureTables'),
    formulas: t('settings.featureFormulas'),
    'layout-analysis': t('settings.featureLayoutAnalysis'),
    metadata: t('settings.featureMetadata'),
  };
  return labels[feature] || feature;
}

/** What a document parsing service reads: the formats, and what it takes out of them. */
export function PDFSettings({ entry }: Pick<ServicePanelProps, 'entry'>) {
  const { t } = useI18n();
  const providerId = entry.registryId as PDFProviderId;
  const pdfProvider = PDF_PROVIDERS[providerId];
  return (
    <SettingsGroup
      // A self-hosted MinerU without the extras reads fewer formats.
      note={providerId === 'mineru' && t('settings.mineruSelfHostFormatsNote')}
    >
      <SettingsRow field="wide" label={t('settings.supportedFormats')}>
        <span className="w-full text-sm font-medium @xl:text-right">
          {getFormatLabelsForProviders([providerId]).join(' · ')}
        </span>
      </SettingsRow>
      {pdfProvider && (
        <SettingsRow field="wide" label={t('settings.pdfFeatures')}>
          <span className="w-full text-sm font-medium @xl:text-right">
            {pdfProvider.features.map((feature) => getFeatureLabel(feature, t)).join(' · ')}
          </span>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
