'use client';

import { useState, useCallback, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';
import { Check, Loader2 } from 'lucide-react';
import { modelChange, modelRef } from '@/lib/model-settings/edit';
import { reportApply, rootUse, type ServicePanelProps } from './server-settings';
import { SettingsGroup, SettingsNote, SettingsOutcome } from './settings-layout';

interface WorkflowEntry {
  id: string;
  name: string;
}

/** A model the row makes the workspace's image model, with a check while it is. */
function PickRow({
  name,
  id,
  picked,
  disabled,
  onPick,
}: {
  name: string;
  id: string;
  picked: boolean;
  disabled?: boolean;
  onPick: () => void;
}) {
  return (
    <div className="flex items-center">
      <button
        type="button"
        disabled={disabled}
        aria-pressed={picked}
        title={id}
        onClick={onPick}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg py-2 text-left text-[13.5px] font-medium outline-none hover:text-(--settings-accent) focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:hover:text-inherit"
      >
        <span className="min-w-0 flex-1 break-words">{name}</span>
        {picked && (
          <Check
            className="size-4 shrink-0 text-(--settings-accent)"
            strokeWidth={2.6}
            aria-hidden="true"
          />
        )}
      </button>
    </div>
  );
}

/**
 * ComfyUI's workflows, which it has instead of models; picking one makes it the
 * workspace's image model.
 */
export function ImageSettings({ view, apply, entry }: ServicePanelProps) {
  const { t } = useI18n();
  const isComfyUI = entry.registryId === 'comfyui-image';
  const use = rootUse(view, 'image', entry.id);

  // Picking a model (a workflow, for ComfyUI) makes it the workspace's image model.
  const pickImageModel = async (modelId: string) => {
    if (!use.slot || use.slot.locked || !entry.provider) return;
    reportApply(await apply(modelChange(use.slot, modelRef(entry.id, modelId)), view), t);
  };

  // ComfyUI workflow list state
  const [workflows, setWorkflows] = useState<WorkflowEntry[]>([]);
  const [workflowsLoading, setWorkflowsLoading] = useState(false);
  const [workflowsError, setWorkflowsError] = useState<string | null>(null);

  // Fetch ComfyUI workflows when the provider is selected
  const fetchWorkflows = useCallback(async () => {
    setWorkflowsLoading(true);
    setWorkflowsError(null);
    try {
      const res = await fetch('/api/comfyui-workflows');
      const data = await res.json();
      setWorkflows(data.workflows || []);
    } catch (err) {
      setWorkflowsError(t('settings.comfyuiLoadError').replace('{error}', String(err)));
      setWorkflows([]);
    } finally {
      setWorkflowsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (isComfyUI && entry.provider) {
      void fetchWorkflows();
    }
  }, [isComfyUI, entry.provider, fetchWorkflows]);

  if (!isComfyUI || !entry.provider) return null;
  return (
    <SettingsGroup
      title={t('settings.comfyuiWorkflows')}
      aside={
        <Button variant="ghost" onClick={() => void fetchWorkflows()} disabled={workflowsLoading}>
          {workflowsLoading && <Loader2 className="animate-spin" />}
          {t('settings.comfyuiRefresh')}
        </Button>
      }
      note={workflowsError ? <SettingsOutcome failed>{workflowsError}</SettingsOutcome> : undefined}
    >
      {workflows.length === 0 && (
        <SettingsNote className="py-3">
          {t('settings.comfyuiNoWorkflowsFoundPrefix')} <code className="font-mono">public/</code>.{' '}
          {t('settings.comfyuiAddWorkflowPrefix')} <code className="font-mono">comfyui-*.json</code>{' '}
          {t('settings.comfyuiAddWorkflowSuffix')}
        </SettingsNote>
      )}
      {workflows.map((workflow) => (
        <PickRow
          key={workflow.id}
          name={workflow.name}
          id={workflow.id}
          picked={use.inUse && use.modelId === workflow.id}
          disabled={use.slot?.locked}
          onPick={() => void pickImageModel(workflow.id)}
        />
      ))}
    </SettingsGroup>
  );
}
