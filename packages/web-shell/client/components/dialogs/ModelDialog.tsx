import {
  ModelRefreshControl,
  ModelRefreshError,
  type ModelRefreshState,
} from '../ModelRefreshControl';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { validChannelKey } from '../../utils/model-channel';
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
  | 'image';

interface ModelDialogProps {
  modelRefresh?: ModelRefreshState;
  mode?: ModelDialogMode;
  loading?: boolean;
  error?: Error;
  onSelect: (modelId: string) => void;
  models?: ModelDialogModel[];
  currentModelId?: string;
  filterModel?: (model: ModelDialogModel) => boolean;
}

export interface ModelDialogModel {
  id: string;
  baseModelId?: string;
  label?: string;
  channelKey?: string;
  authType?: string;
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
  modelRefresh,
  mode = 'main',
  loading = false,
  error,
  onSelect,
  models,
  currentModelId,
  filterModel,
}: ModelDialogProps) {
  const connection = useConnection();
  const currentModel = currentModelId ?? connection.currentModel ?? '';
  const availableModels = useMemo(() => {
    const candidates =
      models ?? ((connection.models ?? []) as ModelDialogModel[]);
    return filterModel ? candidates.filter(filterModel) : candidates;
  }, [models, connection.models, filterModel]);
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const isFastMode = mode === 'fast';
  const isCompactionMode = mode === 'compaction';
  const isVoiceMode = mode === 'voice';
  const isVisionMode = mode === 'vision';
  const currentIdx = availableModels.findIndex(
    (m) =>
      m.id === currentModel ||
      (isVoiceMode &&
        currentModel?.split('\0')[0] === `${getAuthType(m)}:${m.id}` &&
        (!currentModel.includes('\0') ||
          currentModel.split('\0')[1] === m.baseUrl)),
  );
  const initialIndex =
    currentIdx >= 0
      ? currentIdx
      : (isFastMode ||
            isCompactionMode ||
            isVoiceMode ||
            isVisionMode ||
            mode === 'advisor' ||
            mode === 'image') &&
          currentModel
        ? -1
        : 0;
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  // Follow the current model until the user first navigates: models arrive
  // asynchronously, and the current model itself can change while the dialog
  // is open (e.g. another client sharing the session switches models) — the
  // highlight, detail panel and Enter must track it. Once the user has moved
  // the highlight themselves, it is theirs and must not be stolen.
  const userNavigatedRef = useRef(false);
  useEffect(() => {
    if (userNavigatedRef.current || availableModels.length === 0) return;
    setActiveIndex(initialIndex);
  }, [availableModels.length, initialIndex]);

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

  const selectedModel = availableModels[activeIndex];

  const confirm = (index: number) => {
    const model = availableModels[index];
    if (model && !model.disabled && !loading && !error) onSelect(model.id);
  };

  const { keyboardMode } = useListboxKeyboard({
    itemCount: availableModels.length,
    activeIndex,
    onActiveIndexChange: moveHighlight,
    onConfirm: confirm,
  });

  useEffect(() => {
    const el = listRef.current?.children[activeIndex] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  return (
    <div className={styles.layout}>
      <div
        className={`${styles.list} ${keyboardMode ? styles.keyboardOnly : ''}`}
        ref={listRef}
        role="listbox"
        tabIndex={0}
        aria-activedescendant={
          activeIndex >= 0 && availableModels.length > 0
            ? `model-opt-${activeIndex}`
            : undefined
        }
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
                    : mode === 'image'
                      ? t('model.setImage')
                      : t('model.select')
        }
        data-web-shell-model-dialog
      >
        {availableModels.length === 0 ? (
          <div className={styles.empty} role={error ? 'alert' : 'status'}>
            {error?.message ??
              t(loading ? 'settings.models.loading' : 'model.none')}
          </div>
        ) : null}
        {availableModels.map((model, index) => {
          const selected = index === activeIndex;
          // Only the first id match is the "current" one. `currentModel` is just
          // an id string, so when two providers expose the same model id we
          // cannot tell them apart here — mark one, consistent with the initial
          // highlight (which also lands on `currentIdx`, the first match).
          const isCurrent = index === currentIdx;
          const authType = getAuthType(model);
          const channelKey = validChannelKey(model.channelKey);
          return (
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
              {authType ? (
                <span className={styles.provider}>[{authType}]</span>
              ) : null}
              <span className={styles.label}>{getModelName(model)}</span>
              {channelKey ? (
                <bdi className={styles.badge} data-model-channel-key="">
                  #{channelKey.slice(0, 8)}
                </bdi>
              ) : null}
              {model.disabled ? (
                <span className={styles.badge}>
                  {t('environment.unavailable')}
                </span>
              ) : null}
              {model.isRuntime ? (
                <span className={styles.badge}>{t('common.runtime')}</span>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* A disabled row is a pinned stored value the catalogue no longer offers:
          it carries no verified modality or context facts, so claiming "text
          only / unknown" would describe the opposite of what is configured.
          Image and compaction modes also hide them for their empty-id default rows. */}
      {selectedModel &&
      !selectedModel.disabled &&
      ((mode !== 'image' && mode !== 'compaction') || selectedModel.id) ? (
        <>
          <div className={styles.divider} />
          <div className={styles.detail}>
            <DetailRow
              label={t('model.modality')}
              value={formatModalities(selectedModel.modalities, t)}
            />
            <DetailRow
              label={t('model.contextWindow')}
              value={formatContextWindow(selectedModel.contextWindow, t)}
            />
            {getAuthType(selectedModel) !== 'qwen-oauth' &&
            getAuthType(selectedModel) !== 'qwen-subscription' ? (
              <>
                <DetailRow
                  label={t('model.baseUrl')}
                  value={selectedModel.baseUrl ?? t('model.default')}
                />
                <DetailRow
                  label={t('model.apiKey')}
                  value={selectedModel.envKey ?? t('model.notSet')}
                />
              </>
            ) : null}
          </div>
        </>
      ) : null}
      {modelRefresh?.refresh ? (
        <div className={styles.toolbar}>
          <ModelRefreshControl state={modelRefresh} />
          <ModelRefreshError state={modelRefresh} />
        </div>
      ) : null}
    </div>
  );
}
