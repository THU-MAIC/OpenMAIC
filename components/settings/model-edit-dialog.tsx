'use client';

import { type ReactNode, useState, useCallback, useEffect } from 'react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Loader2, CheckCircle, XCircle } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { ProviderFailure } from './server-settings';
import { testProvider } from '@/lib/model-settings/provider-checks';
import { cn } from '@/lib/utils';

interface ModelEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The model id being edited ('' for a new model). */
  modelId: string;
  isNew: boolean;
  /** The saved provider, for testing the model; undefined until the service is saved. */
  providerId?: string;
  /** The context window declared for this model, if any. */
  contextWindow?: number;
  /** Opt-in vision flag declared for this model, if any. */
  vision?: boolean;
  /** Effective vision capability shown when editing an existing model without an explicit flag. */
  effectiveVision?: boolean;
  onSave: (modelId: string, contextWindow?: number, vision?: boolean) => void | Promise<void>;
}

/** A context-window input as a positive integer, or undefined when left empty. */
function parseContextWindow(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isInteger(value) && value > 0 ? value : Number.NaN;
}

/**
 * Add or edit a model of a language model service: its id, an optional
 * declared context window, an opt-in vision flag for models not in the
 * built-in catalogue, and a test of it on the server. A model's name and
 * remaining capabilities come from the built-in catalogue, which still wins
 * when it knows the model.
 */
export function ModelEditDialog({
  open,
  onOpenChange,
  modelId,
  isNew,
  providerId,
  contextWindow,
  vision,
  effectiveVision,
  onSave,
}: ModelEditDialogProps) {
  const { t } = useI18n();
  const [id, setId] = useState(modelId);
  const [contextWindowText, setContextWindowText] = useState(
    contextWindow !== undefined ? String(contextWindow) : '',
  );
  const [supportsVision, setSupportsVision] = useState(vision ?? effectiveVision ?? false);
  const [visionTouched, setVisionTouched] = useState(false);
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testMessage, setTestMessage] = useState<ReactNode>('');

  // Start from the model being edited, and reset the test, whenever the dialog opens.
  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset state when dialog opens
      setId(modelId);
      setContextWindowText(contextWindow !== undefined ? String(contextWindow) : '');
      setSupportsVision(vision ?? effectiveVision ?? false);
      setVisionTouched(false);
      setTestStatus('idle');
      setTestMessage('');
    }
  }, [open, modelId, contextWindow, vision, effectiveVision]);

  const parsedContextWindow = parseContextWindow(contextWindowText);

  const handleTestModel = useCallback(async () => {
    if (!providerId || !id.trim()) return;
    setTestStatus('testing');
    setTestMessage('');
    try {
      await testProvider(providerId, { capability: 'chat', model: id.trim() });
      setTestStatus('success');
      setTestMessage(t('settings.connectionSuccess'));
    } catch (error) {
      setTestStatus('error');
      setTestMessage(<ProviderFailure error={error} />);
    }
  }, [id, providerId, t]);

  const title = isNew ? t('settings.addNewModel') : t('settings.editModel');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">
          {isNew ? t('settings.addNewModelDescription') : t('settings.editModelDescription')}
        </DialogDescription>
        <div className="space-y-4">
          <div className="pb-3 border-b">
            <h2 className="text-lg font-semibold">{title}</h2>
          </div>

          {/* Model ID */}
          <div className="space-y-2">
            <Label>{t('settings.modelId')}</Label>
            <Input
              placeholder={t('settings.modelIdPlaceholder')}
              value={id}
              onChange={(e) => {
                setId(e.target.value);
                setTestStatus('idle');
                setTestMessage('');
              }}
            />
            <p className="text-xs text-muted-foreground">
              {t('settings.serverConfig.modelFromCatalogue')}
            </p>
          </div>

          {/* Declared context window */}
          <div className="space-y-2">
            <Label>{t('settings.contextWindowTokens')}</Label>
            <Input
              inputMode="numeric"
              placeholder={t('settings.contextWindowTokensPlaceholder')}
              value={contextWindowText}
              onChange={(e) => setContextWindowText(e.target.value)}
              aria-invalid={Number.isNaN(parsedContextWindow) || undefined}
              className="h-8"
            />
            <p
              className={cn(
                'text-xs',
                Number.isNaN(parsedContextWindow) ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {Number.isNaN(parsedContextWindow)
                ? t('settings.contextWindowInvalid')
                : t('settings.contextWindowHint')}
            </p>
          </div>

          {/* Supports images (opt-in vision capability for custom models) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="model-supports-images">{t('settings.supportsImages')}</Label>
              <Switch
                id="model-supports-images"
                checked={supportsVision}
                onCheckedChange={(checked) => {
                  setSupportsVision(checked);
                  setVisionTouched(true);
                }}
              />
            </div>
            <p className="text-xs text-muted-foreground">{t('settings.supportsImagesHint')}</p>
          </div>

          {/* Test Model */}
          <div className="space-y-3 pt-3 border-t">
            <div className="flex items-center justify-between">
              <Label className="text-base">{t('settings.testModel')}</Label>
              <Button
                variant="outline"
                size="sm"
                onClick={handleTestModel}
                disabled={!id.trim() || !providerId || testStatus === 'testing'}
                className={cn(
                  testStatus === 'success' && 'border-green-600 text-green-600 hover:bg-green-50',
                  testStatus === 'error' && 'border-red-600 text-red-600 hover:bg-red-50',
                )}
              >
                {testStatus === 'testing' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {testStatus === 'success' && <CheckCircle className="mr-2 h-4 w-4" />}
                {testStatus === 'error' && <XCircle className="mr-2 h-4 w-4" />}
                {testStatus === 'testing' ? t('settings.testing') : t('settings.testConnection')}
              </Button>
            </div>
            {testMessage && (
              <div
                className={cn(
                  'rounded-lg p-3 text-sm',
                  testStatus === 'success' &&
                    'bg-green-50 text-green-700 border border-green-200 dark:bg-green-950/50 dark:text-green-400 dark:border-green-800',
                  testStatus === 'error' &&
                    'bg-red-50 text-red-700 border border-red-200 dark:bg-red-950/50 dark:text-red-400 dark:border-red-800',
                )}
              >
                <div className="flex items-start gap-2 flex-wrap">
                  {testStatus === 'success' && <CheckCircle className="h-4 w-4 mt-0.5 shrink-0" />}
                  {testStatus === 'error' && <XCircle className="h-4 w-4 mt-0.5 shrink-0" />}
                  <div className="flex-1 break-words">{testMessage}</div>
                </div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 pt-3 border-t">
            <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              {t('settings.cancelEdit')}
            </Button>
            <Button
              size="sm"
              disabled={!id.trim() || Number.isNaN(parsedContextWindow)}
              onClick={() => {
                if (!id.trim() || Number.isNaN(parsedContextWindow)) {
                  return;
                }
                void onSave(
                  id.trim(),
                  parsedContextWindow,
                  visionTouched ? supportsVision : vision,
                );
              }}
            >
              {t('settings.saveModel')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
