'use client';

// The models of a service, each with a switch, and a line to add one by its id. It
// edits a draft: nothing is saved until the form is.

import { useEffect, useId, useRef, useState } from 'react';
import { Loader2, Plus, SlidersHorizontal, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';

import { SettingsPopoverContent } from './settings-dialog-context';
import { formatContextWindow } from './utils';

const SF = 'settings.serviceForm';

/** More models than this get a search box. */
const SEARCH_FROM = 10;

export interface ModelDraft {
  id: string;
  name: string;
  enabled: boolean;
  /** Typed in here: it can be taken out again. */
  added?: boolean;
  /** What the catalogue says, for a model whose options are left alone. */
  knownWindow?: number;
  knownVision?: boolean;
  /** Declared by the workspace: the context window as typed, and whether it reads images. */
  window: string;
  vision?: boolean;
}

/** A typed context window: undefined when empty, NaN when it is no whole number. */
export function parseWindow(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : Number.NaN;
}

function ModelRow({
  model,
  options,
  onChange,
  onRemove,
}: {
  model: ModelDraft;
  /** Language models declare a context window and whether they read images. */
  options: boolean;
  onChange: (change: Partial<ModelDraft>) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const invalid = Number.isNaN(parseWindow(model.window));
  const ids = useId();
  const window = parseWindow(model.window) || model.knownWindow;
  return (
    <li data-model={model.id}>
      <div className="flex min-h-10 items-center gap-2 py-1 pe-3 ps-3">
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-[13px]',
            model.enabled ? 'font-medium' : 'text-(--settings-mute)',
          )}
          title={model.name === model.id ? model.id : `${model.name} (${model.id})`}
        >
          {model.name}
        </span>
        {!!window && (
          <span className="shrink-0 text-xs tabular-nums text-(--settings-mute)">
            {formatContextWindow(window)}
          </span>
        )}
        {options && (
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`${t(`${SF}.modelOptions`)} ${model.id}`}
                title={t(`${SF}.modelOptions`)}
                className={cn(
                  'text-(--settings-mute) data-[state=open]:bg-(--settings-hover) data-[state=open]:text-foreground',
                  invalid && 'text-(--settings-danger)',
                )}
              >
                <SlidersHorizontal aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <SettingsPopoverContent
              aria-label={`${t(`${SF}.modelOptions`)} ${model.name}`}
              data-testid="model-options"
              className="w-[272px] p-3 text-[13px]"
              // Enter in the field does not save the form behind the options.
              onKeyDown={(event) => {
                if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
                  event.preventDefault();
                }
              }}
            >
              <p className="mb-2 truncate font-semibold leading-5" title={model.id}>
                {model.name}
              </p>
              <div className="flex min-h-8 items-center justify-between gap-3">
                <label htmlFor={`${ids}-window`} className="min-w-0 text-(--settings-soft)">
                  {t(`${SF}.contextWindow`)}
                </label>
                <span className="relative w-[132px] shrink-0">
                  <Input
                    id={`${ids}-window`}
                    inputMode="numeric"
                    name={`model-window-${model.id}`}
                    value={model.window}
                    placeholder={model.knownWindow ? String(model.knownWindow) : '128000'}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? `${ids}-invalid` : undefined}
                    onChange={(event) => onChange({ window: event.target.value })}
                    className="pe-14 tabular-nums"
                  />
                  <span
                    className="pointer-events-none absolute inset-y-0 end-2.5 flex items-center text-xs text-(--settings-mute)"
                    aria-hidden="true"
                  >
                    tokens
                  </span>
                </span>
              </div>
              {invalid && (
                <p
                  id={`${ids}-invalid`}
                  role="alert"
                  className="mt-1 text-xs leading-5 text-(--settings-danger)"
                >
                  {t('settings.contextWindowInvalid')}
                </p>
              )}
              <div
                className="mt-1.5 flex min-h-8 items-center justify-between gap-3"
                title={t('settings.supportsImagesHint')}
              >
                <label htmlFor={`${ids}-vision`} className="min-w-0 text-(--settings-soft)">
                  {t('settings.supportsImages')}
                </label>
                <Switch
                  id={`${ids}-vision`}
                  checked={model.vision ?? model.knownVision ?? false}
                  onCheckedChange={(vision) => onChange({ vision })}
                />
              </div>
            </SettingsPopoverContent>
          </Popover>
        )}
        {model.added && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`${t('settings.deleteModel')} ${model.id}`}
            title={t('settings.deleteModel')}
            onClick={onRemove}
            className="text-(--settings-mute)"
          >
            <X aria-hidden="true" />
          </Button>
        )}
        <Switch
          checked={model.enabled}
          aria-label={model.id}
          onCheckedChange={(enabled) => onChange({ enabled })}
        />
      </div>
    </li>
  );
}

export function ModelListField({
  models,
  options,
  placeholder,
  invalid,
  fetching,
  onFetch,
  onReset,
  onChange,
}: {
  models: readonly ModelDraft[];
  options: boolean;
  placeholder?: string;
  invalid?: boolean;
  fetching?: boolean;
  /** Asks the service what it has; unset where it cannot be asked. */
  onFetch?: () => void;
  /** Back to the built-in list; unset where there is none, or nothing changed. */
  onReset?: () => void;
  onChange: (models: ModelDraft[]) => void;
}) {
  const { t } = useI18n();
  const [typed, setTyped] = useState('');
  const [query, setQuery] = useState('');
  const list = useRef<HTMLUListElement>(null);
  const justAdded = useRef(false);
  // An added model lands at the end of a list that scrolls: show it.
  useEffect(() => {
    if (!justAdded.current) return;
    justAdded.current = false;
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [models]);
  const add = () => {
    // A pasted list adds every id in it.
    const ids = [...new Set(typed.split(/[\s,]+/).filter(Boolean))];
    if (!ids.length) return;
    const known = new Set(models.map((model) => model.id));
    onChange([
      ...models.map((model) => (ids.includes(model.id) ? { ...model, enabled: true } : model)),
      ...ids
        .filter((id) => !known.has(id))
        .map((id) => ({ id, name: id, enabled: true, added: true, window: '' })),
    ]);
    justAdded.current = ids.some((id) => !known.has(id));
    setTyped('');
    setQuery('');
  };
  const wanted = query.trim().toLowerCase();
  const shown = models.filter(
    (model) => !wanted || `${model.name} ${model.id}`.toLowerCase().includes(wanted),
  );
  return (
    <div
      data-testid="model-list"
      className={cn(
        'overflow-hidden rounded-lg border bg-(--settings-control)',
        invalid && 'border-(--settings-danger)',
      )}
    >
      {models.length > SEARCH_FROM && (
        <input
          type="search"
          name="model-search"
          value={query}
          aria-label={t(`${SF}.searchModels`)}
          placeholder={t(`${SF}.searchModels`)}
          onChange={(event) => setQuery(event.target.value)}
          className="settings-focus block h-9 w-full border-b bg-transparent px-3 text-[13px] outline-none -outline-offset-2! placeholder:text-(--settings-mute)"
        />
      )}
      {shown.length > 0 && (
        <ul
          ref={list}
          className="max-h-[252px] divide-y overflow-y-auto overscroll-contain border-b"
        >
          {shown.map((model) => (
            <ModelRow
              key={model.id}
              model={model}
              options={options}
              onChange={(change) =>
                onChange(
                  models.map((entry) => (entry.id === model.id ? { ...entry, ...change } : entry)),
                )
              }
              onRemove={() => onChange(models.filter((entry) => entry.id !== model.id))}
            />
          ))}
        </ul>
      )}
      <div data-testid="model-add" className="flex flex-wrap items-center gap-2 p-2">
        <Input
          name="model-add"
          value={typed}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-label={t(`${SF}.addModelPlaceholder`)}
          placeholder={placeholder ?? t(`${SF}.addModelPlaceholder`)}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            add();
          }}
          className="min-w-32 flex-1"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8"
          disabled={!typed.trim()}
          onClick={add}
        >
          <Plus aria-hidden="true" />
          {t(`${SF}.addModel`)}
        </Button>
        {onFetch && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8"
            disabled={fetching}
            onClick={onFetch}
          >
            {fetching && <Loader2 className="animate-spin" aria-hidden="true" />}
            {t('settings.fetchModels')}
          </Button>
        )}
        {onReset && (
          <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onReset}>
            {t('settings.reset')}
          </Button>
        )}
      </div>
    </div>
  );
}
