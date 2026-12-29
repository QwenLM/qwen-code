import {
  ModelRefreshControl,
  ModelRefreshError,
  type ModelRefreshState,
} from '../ModelRefreshControl';
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '../ui/button';
import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import { Pencil, Plus, SearchIcon } from 'lucide-react';
import { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useFilterInput } from '../../hooks/useFilterInput';
import { validChannelKey } from '../../utils/model-channel';
import { ModelChannelsEnabledContext } from '../../ModelChannelsEnabledContext';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { dp } from './dialogStyles';
import styles from './ModelDialog.module.css';

export type ModelDialogMode =
  | 'main'
  | 'fast'
  | 'compaction'
  | 'voice'
  | 'vision'
  | 'advisor'
  | 'video'
  | 'image';

interface ModelDialogProps {
  editModel?: {
    configurations: DaemonModelConfiguration[];
    onClick: (configuration: DaemonModelConfiguration) => void;
  };
  addModel?: { label: string; onClick: () => void };
  modelRefresh?: ModelRefreshState;
  mode?: ModelDialogMode;
  loading?: boolean;
  error?: Error;
  onSelect: (modelId: string) => void;
  models?: ModelDialogModel[];
  currentModelId?: string;
  filterModel?: (model: ModelDialogModel) => boolean;
  defaultOptionLabel?: string;
}

export interface ModelDialogModel {
  id: string;
  baseModelId?: string;
  label?: string;
  channelKey?: string;
  authType?: string;
  videoProtocol?: DaemonModelConfiguration['videoProtocol'];
  contextWindow?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isRuntime?: boolean;
  disabled?: boolean;
}

type T = (key: string, vars?: Record<string, string | number>) => string;

const MODEL_DIALOG_FILTER_THRESHOLD = 6;

function formatContextWindow(size: number | undefined, t: T): string {
  return size
    ? `${size.toLocaleString()} ${t('contextUsage.tokens')}`
    : t('model.contextWindow.unknown');
}

function formatModalities(
  modalities: ModelDialogModel['modalities'],
  t: T,
): string {
  if (!modalities) return t('model.modality.textOnly');
  const parts: string[] = [];
  if (modalities.image) parts.push(t('model.modality.image'));
  if (modalities.pdf) parts.push(t('model.modality.pdf'));
  if (modalities.audio) parts.push(t('model.modality.audio'));
  if (modalities.video) parts.push(t('model.modality.video'));
  if (parts.length === 0) return t('model.modality.textOnly');
  return `${t('model.modality.text')} · ${parts.join(' · ')}`;
}

function getAuthType(model: ModelDialogModel): string | undefined {
  if (model.authType) return model.authType;
  const match = model.id.match(/\(([^()]+)\)$/);
  return match?.[1];
}

function getModelName(model: ModelDialogModel): string {
  if (model.label) return model.label;
  if (model.baseModelId) return model.baseModelId;
  return model.id.replace(/\([^()]+\)$/, '');
}

function shouldShowEndpointDetails(authType: string | undefined): boolean {
  return authType !== 'qwen-oauth' && authType !== 'qwen-subscription';
}

function extractEndpointHost(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).host || undefined;
  } catch {
    return undefined;
  }
}

function matchesModelQuery(
  model: ModelDialogModel,
  normalizedQuery: string,
): boolean {
  const authType = getAuthType(model);
  const host =
    model.id && !model.disabled && shouldShowEndpointDetails(authType)
      ? extractEndpointHost(model.baseUrl)
      : undefined;
  return [
    getModelName(model),
    model.baseModelId ?? '',
    model.id,
    authType ?? '',
    host ?? '',
  ]
    .join('\n')
    .toLowerCase()
    .includes(normalizedQuery);
}

function getModelKey(model: ModelDialogModel): string {
  return [
    model.authType ?? '',
    model.id,
    model.baseUrl ?? '',
    model.envKey ?? '',
    model.channelKey ?? '',
  ].join('\0');
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.detailRow}>
      <span className={styles.detailLabel}>{label}</span>
      <span className={styles.detailValue}>{value}</span>
    </div>
  );
}

export function ModelDialog({
  editModel,
  addModel,
  modelRefresh,
  mode = 'main',
  loading = false,
  error,
  onSelect,
  models,
  currentModelId,
  filterModel,
  defaultOptionLabel,
}: ModelDialogProps) {
  const connection = useConnection();
  const showModelChannels = useContext(ModelChannelsEnabledContext);
  const currentModel =
    currentModelId ?? (mode === 'main' ? connection.currentModel : '') ?? '';
  const allModels = useMemo(() => {
    const candidates =
      models ?? ((connection.models ?? []) as ModelDialogModel[]);
    const base = filterModel ? candidates.filter(filterModel) : candidates;
    if (
      defaultOptionLabel &&
      !loading &&
      !error &&
      (base.length > 0 || Boolean(currentModel)) &&
      !base.some((m) => m.id === '')
    ) {
      return [{ id: '', label: defaultOptionLabel }, ...base];
    }
    return base;
  }, [
    models,
    connection.models,
    filterModel,
    defaultOptionLabel,
    loading,
    error,
    currentModel,
  ]);
  const { t } = useI18n();
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const isFastMode = mode === 'fast';
  const isCompactionMode = mode === 'compaction';
  const isVoiceMode = mode === 'voice';
  const isVisionMode = mode === 'vision';
  const showFilter = allModels.length > MODEL_DIALOG_FILTER_THRESHOLD;

  const findCurrentIndex = (list: readonly ModelDialogModel[]) =>
    list.findIndex(
      (m) =>
        m.id === currentModel ||
        (isVoiceMode &&
          m.id !== '' &&
          currentModel?.split('\0')[0] === `${getAuthType(m)}:${m.id}` &&
          (!currentModel.includes('\0') ||
            currentModel.split('\0')[1] === m.baseUrl)),
    );

  const unfilteredCurrentIdx = findCurrentIndex(allModels);
  const initialIndex =
    unfilteredCurrentIdx >= 0
      ? unfilteredCurrentIdx
      : (isFastMode ||
            isCompactionMode ||
            isVoiceMode ||
            isVisionMode ||
            mode === 'advisor' ||
            mode === 'video' ||
            mode === 'image') &&
          currentModel
        ? -1
        : 0;
  const initialIndexRef = useRef(initialIndex);
  initialIndexRef.current = initialIndex;

  const [activeIndex, setActiveIndex] = useState(initialIndex);
  // Follow the current model until the user first navigates: models arrive
  // asynchronously, and the current model itself can change while the dialog
  // is open (e.g. another client sharing the session switches models) — the
  // highlight, detail panel and Enter must track it. Once the user has moved
  // the highlight themselves, it is theirs and must not be stolen.
  const userNavigatedRef = useRef(false);

  const { filterValue, inputProps } = useFilterInput((next) => {
    if (next.trim()) {
      userNavigatedRef.current = true;
      setActiveIndex(0);
    } else {
      userNavigatedRef.current = false;
      setActiveIndex(initialIndexRef.current);
    }
  });

  const normalizedQuery = showFilter ? filterValue.trim().toLowerCase() : '';
  const availableModels = useMemo(
    () =>
      normalizedQuery
        ? allModels.filter((model) => matchesModelQuery(model, normalizedQuery))
        : allModels,
    [allModels, normalizedQuery],
  );
  const currentIdx = findCurrentIndex(availableModels);

  useEffect(() => {
    if (userNavigatedRef.current || normalizedQuery || allModels.length === 0)
      return;
    setActiveIndex(initialIndex);
  }, [allModels.length, initialIndex, normalizedQuery]);

  const moveHighlight = (index: number) => {
    userNavigatedRef.current = true;
    setActiveIndex(index);
  };

  // Keep the highlight in bounds if the model list refreshes/shrinks while open,
  // so aria-activedescendant, the detail panel and Enter all stay in sync.
  useEffect(() => {
    if (activeIndex >= availableModels.length && availableModels.length > 0) {
      setActiveIndex(availableModels.length - 1);
    }
  }, [availableModels.length, activeIndex]);

  const effectiveActiveIndex =
    availableModels.length === 0
      ? -1
      : activeIndex < 0
        ? -1
        : Math.min(activeIndex, availableModels.length - 1);
  const activeOptionId =
    effectiveActiveIndex >= 0 && availableModels.length > 0
      ? `model-opt-${effectiveActiveIndex}`
      : undefined;
  const selectedModel =
    effectiveActiveIndex >= 0
      ? availableModels[effectiveActiveIndex]
      : undefined;

  const confirm = (index: number) => {
    const model = availableModels[index];
    if (model && !model.disabled && !loading && !error) onSelect(model.id);
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: availableModels.length,
    activeIndex: effectiveActiveIndex,
    onActiveIndexChange: moveHighlight,
    onConfirm: confirm,
  });

  useEffect(() => {
    if (effectiveActiveIndex < 0 || availableModels.length === 0) return;
    const el = listRef.current?.children[effectiveActiveIndex] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [effectiveActiveIndex, availableModels.length]);

  return (
    <div className={styles.layout}>
      {showFilter ? (
        <div className={styles.searchWrap}>
          <SearchIcon
            size={14}
            className={styles.searchIcon}
            aria-hidden="true"
          />
          <input
            type="search"
            className={styles.searchInput}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            aria-label={t('settings.models.filter')}
            placeholder={t('settings.models.filter')}
            {...inputProps}
          />
        </div>
      ) : null}
      <div
        id={listId}
        className={`${styles.list} ${keyboardMode ? styles.keyboardOnly : ''}`}
        ref={listRef}
        role="listbox"
        tabIndex={0}
        aria-activedescendant={activeOptionId}
        aria-label={
          isFastMode
            ? t('model.setFast')
            : isCompactionMode
              ? t('model.setCompaction')
              : isVoiceMode
                ? t('model.setVoice')
                : isVisionMode
                  ? t('model.setVision')
                  : mode === 'advisor'
                    ? t('model.setAdvisor')
                    : mode === 'video'
                      ? t('model.setVideo')
                      : mode === 'image'
                        ? t('model.setImage')
                        : t('model.select')
        }
        data-web-shell-model-dialog
      >
        {availableModels.length === 0 ? (
          <div className={styles.empty} role={error ? 'alert' : 'status'}>
            {error?.message ??
              t(
                loading
                  ? 'settings.models.loading'
                  : normalizedQuery && allModels.length > 0
                    ? 'settings.models.noMatches'
                    : 'model.none',
              )}
          </div>
        ) : null}
        {availableModels.map((model, index) => {
          const selected = index === effectiveActiveIndex;
          // Only the first id match is the "current" one. `currentModel` is just
          // an id string, so when two providers expose the same model id we
          // cannot tell them apart here — mark one, consistent with the initial
          // highlight (which also lands on `currentIdx`, the first match).
          const isCurrent = index === currentIdx;
          const isDefaultOption = model.id === '';
          const authType = getAuthType(model);
          const channelKey = showModelChannels
            ? validChannelKey(model.channelKey)
            : undefined;
          const matches =
            editModel &&
            model.id &&
            !model.disabled &&
            !model.isRuntime &&
            shouldShowEndpointDetails(authType)
              ? editModel.configurations.filter(
                  (c) =>
                    c.authType === authType &&
                    c.modelId === (model.baseModelId ?? model.id) &&
                    (c.baseUrl ?? '') === (model.baseUrl ?? ''),
                )
              : [];
          const editable =
            matches.length === 1 && matches[0]?.canEditContextWindow !== false
              ? matches[0]
              : undefined;
          const host =
            !isDefaultOption &&
            !model.disabled &&
            shouldShowEndpointDetails(authType)
              ? extractEndpointHost(model.baseUrl)
              : undefined;
          const capabilityHints: string[] = [];
          if (!isDefaultOption && !model.disabled) {
            if (model.modalities?.image || model.modalities?.video) {
              capabilityHints.push(t('model.capability.vision'));
            }
            if (model.modalities?.audio && !isVoiceMode) {
              capabilityHints.push(t('model.capability.audio'));
            }
          }
          const hasMeta =
            Boolean(channelKey) ||
            Boolean(host) ||
            capabilityHints.length > 0 ||
            Boolean(model.disabled) ||
            Boolean(model.isRuntime);
          const option = (
            <div
              key={getModelKey(model)}
              id={`model-opt-${index}`}
              role="option"
              // aria-selected marks the actual current model; the roving
              // keyboard highlight is conveyed by aria-activedescendant + the
              // visual `.selected` class, not by aria-selected.
              aria-selected={isCurrent}
              aria-disabled={model.disabled || undefined}
              className={`${styles.row} ${selected ? styles.selected : ''} ${
                isCurrent ? dp('dialog-current') : ''
              }`}
              data-web-shell-model-option
              data-model-id={model.id}
              onClick={() => confirm(index)}
              onMouseMove={() => moveHighlight(index)}
            >
              <span className={styles.number}>{index + 1}.</span>
              {authType && mode !== 'video' ? (
                <span className={styles.provider}>[{authType}]</span>
              ) : null}
              <span className={styles.label}>{getModelName(model)}</span>
              {hasMeta ? (
                <span className={styles.meta}>
                  {channelKey ? (
                    <bdi className={styles.badge} data-model-channel-key="">
                      #{channelKey.slice(0, 8)}
                    </bdi>
                  ) : null}
                  {host ? (
                    <span className={styles.host} title={host}>
                      {host}
                    </span>
                  ) : null}
                  {capabilityHints.map((hint) => (
                    <span key={hint} className={styles.capability}>
                      {hint}
                    </span>
                  ))}
                  {model.disabled ? (
                    <span className={styles.badge}>
                      {t('environment.unavailable')}
                    </span>
                  ) : null}
                  {model.isRuntime ? (
                    <span className={styles.badge}>{t('common.runtime')}</span>
                  ) : null}
                </span>
              ) : null}
            </div>
          );
          return editable && editModel ? (
            <div key={getModelKey(model)} className="flex items-center gap-1">
              {option}
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                title={t('settings.models.editConfiguration')}
                aria-label={`${t('settings.models.editConfiguration')} ${getModelName(model)}`}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ')
                    event.stopPropagation();
                }}
                onClick={() => editModel.onClick(editable)}
              >
                <Pencil aria-hidden="true" />
              </Button>
            </div>
          ) : (
            option
          );
        })}
      </div>

      {/* A disabled row is a pinned stored value the catalogue no longer offers:
          it carries no verified modality or context facts, so claiming "text
          only / unknown" would describe the opposite of what is configured.
          Empty-id default/clear rows also hide model metadata. */}
      {selectedModel && !selectedModel.disabled && Boolean(selectedModel.id) ? (
        <>
          <div className={styles.divider} />
          <div className={styles.detail}>
            {mode === 'video' ? (
              <DetailRow
                label={t('auth.videoProtocol')}
                value={
                  selectedModel.videoProtocol === 'dashscope-video'
                    ? 'DashScope Video'
                    : selectedModel.videoProtocol === 'openai-videos'
                      ? 'OpenAI-compatible Videos'
                      : t('model.notSet')
                }
              />
            ) : (
              <>
                <DetailRow
                  label={t('model.modality')}
                  value={formatModalities(selectedModel.modalities, t)}
                />
                <DetailRow
                  label={t('model.contextWindow')}
                  value={formatContextWindow(selectedModel.contextWindow, t)}
                />
              </>
            )}
            {shouldShowEndpointDetails(getAuthType(selectedModel)) ? (
              <>
                <DetailRow
                  label={t('model.baseUrl')}
                  value={selectedModel.baseUrl ?? t('model.default')}
                />
                <DetailRow
                  label={t('model.apiKey')}
                  value={
                    mode === 'video' && selectedModel.envKey
                      ? t('settings.models.savedReference')
                      : (selectedModel.envKey ?? t('model.notSet'))
                  }
                />
              </>
            ) : null}
          </div>
        </>
      ) : null}
      {addModel && (
        <div className="shrink-0 border-t border-border p-2">
          <Button
            type="button"
            variant="ghost"
            className="w-full justify-start"
            onClick={addModel.onClick}
          >
            <Plus aria-hidden="true" />
            {addModel.label}
          </Button>
        </div>
      )}
      {modelRefresh?.refresh ? (
        <div className={styles.toolbar}>
          <ModelRefreshControl state={modelRefresh} />
          <ModelRefreshError state={modelRefresh} />
        </div>
      ) : null}
    </div>
  );
}
