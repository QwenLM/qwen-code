/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import type {
  DaemonModelConfiguration,
  DaemonModelConfigurationPatch,
  DaemonModelConfigurationPurpose,
  DaemonModelConfigurationUpdateResult,
  DaemonModelConnectionTestResult,
  DaemonModelEditablePurpose,
  DaemonModelWireApi,
} from '@qwen-code/sdk/daemon';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Field, FieldDescription, FieldLabel } from '../ui/field';
import { Input } from '../ui/input';
import { VideoEndpointHint } from './VideoEndpointHint';
import styles from './ModelProviderEditDialog.module.css';

const MAX_MODEL_ID_LENGTH = 256;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_KEY_LENGTH = 128;
const MAX_CONTEXT_WINDOW = 10_000_000;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function getModelIdErrorKey(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return 'settings.models.modelIdRequired';
  if (trimmed.length > MAX_MODEL_ID_LENGTH) {
    return 'settings.models.modelIdTooLong';
  }
  if (hasControlChar(trimmed)) return 'settings.models.invalidModelId';
  // Mirror the server: the id must round-trip as a bare selector, so commas,
  // reserved keywords (`fast`/`inherit`) and `<AuthType>:`-qualified strings are
  // rejected.
  let parsed: ReturnType<typeof resolveModelId>;
  try {
    parsed = resolveModelId(trimmed);
  } catch {
    parsed = undefined;
  }
  if (
    trimmed.includes(',') ||
    !parsed ||
    parsed.authType !== undefined ||
    parsed.modelId !== trimmed
  ) {
    return 'settings.models.modelIdNotBare';
  }
  return undefined;
}

const EDITABLE_PURPOSES: readonly DaemonModelEditablePurpose[] = [
  'chat',
  'fast',
  'vision',
  'image',
  'video',
  'voice',
];

export interface ModelProviderEditDialogEntry {
  rowKey: string;
  name: string;
  modelId: string;
  description?: string;
  baseUrl?: string;
  envKey?: string;
  details: string[];
  configuration?: DaemonModelConfiguration;
}

export interface ModelProviderEditDialogProps {
  open: boolean;
  editImmediately?: boolean;
  onOpenChange: (open: boolean) => void;
  onRestoreFocus?: () => void;
  onSavedKey?: (nextKey: string, nextModelId?: string) => void;
  entry: ModelProviderEditDialogEntry | undefined;
  busy: boolean;
  stale?: boolean;
  onUpdateConfiguration?: (
    key: string,
    patch: DaemonModelConfigurationPatch,
  ) => Promise<DaemonModelConfigurationUpdateResult>;
  onUpdateContextWindow?: (
    key: string,
    contextWindowSize: number | null,
  ) => Promise<DaemonModelConfigurationUpdateResult>;
  onTestConnection?: (key: string) => Promise<DaemonModelConnectionTestResult>;
}

interface ProviderEditDraft {
  modelId: string;
  name: string;
  baseUrl: string;
  envKey: string;
  wireApi: DaemonModelWireApi;
  purpose: DaemonModelEditablePurpose;
  videoProtocol: NonNullable<DaemonModelConfiguration['videoProtocol']>;
  contextWindowSize: string;
}

interface ProviderEditDraftState {
  draft: ProviderEditDraft;
  baseline: DaemonModelConfiguration;
  originKey?: string;
}

function isOpenAiConfiguration(config: DaemonModelConfiguration): boolean {
  return (
    config.authType === 'openai' ||
    config.authType === 'openai-responses' ||
    config.wireApi !== undefined
  );
}

function resolveInitialWireApi(
  config: DaemonModelConfiguration,
): DaemonModelWireApi {
  if (config.wireApi === 'responses' || config.wireApi === 'chat-completions') {
    return config.wireApi;
  }
  return config.authType === 'openai-responses'
    ? 'responses'
    : 'chat-completions';
}

function resolveInitialPurpose(
  config: DaemonModelConfiguration,
): DaemonModelEditablePurpose {
  return config.purpose === 'realtime' ? 'chat' : config.purpose;
}

function createInitialDraft(
  config: DaemonModelConfiguration,
): ProviderEditDraft {
  return {
    modelId: config.modelId,
    name: config.name ?? '',
    baseUrl: config.baseUrl ?? '',
    envKey: config.envKey ?? '',
    wireApi: resolveInitialWireApi(config),
    purpose: resolveInitialPurpose(config),
    videoProtocol: config.videoProtocol ?? 'dashscope-video',
    contextWindowSize: config.contextWindowSize?.toString() ?? '',
  };
}

function isValidBaseUrlInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.length > 1024) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

function isValidEnvKeyInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return trimmed.length <= MAX_ENV_KEY_LENGTH && ENV_KEY_PATTERN.test(trimmed);
}

function isValidContextWindowInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return (
    /^\d+$/.test(trimmed) &&
    Number(trimmed) >= 1 &&
    Number(trimmed) <= MAX_CONTEXT_WINDOW
  );
}

function formatPurposeLabel(
  t: (key: string, params?: Record<string, string | number>) => string,
  purpose: DaemonModelConfigurationPurpose,
): string {
  if (purpose === 'chat') return t('auth.purpose.chat');
  if (purpose === 'video') return t('auth.purpose.video');
  if (purpose === 'image') return t('auth.purpose.image');
  if (purpose === 'voice') return t('auth.purpose.voice');
  if (purpose === 'fast') return t('settings.models.purpose.fast');
  if (purpose === 'vision') return t('settings.models.purpose.vision');
  return t('settings.models.purpose.realtime');
}

function formatWireApiLabel(
  t: (key: string) => string,
  wireApi: DaemonModelWireApi,
): string {
  return wireApi === 'responses'
    ? t('settings.models.wireApi.responses')
    : t('settings.models.wireApi.chatCompletions');
}

function rebaseDraftForExternalUpdate(
  state: ProviderEditDraftState,
  nextConfig: DaemonModelConfiguration,
): ProviderEditDraftState {
  const prevInitial = createInitialDraft(state.baseline);
  const nextInitial = createInitialDraft(nextConfig);
  return {
    baseline: nextConfig,
    draft: {
      modelId:
        state.draft.modelId === prevInitial.modelId
          ? nextInitial.modelId
          : state.draft.modelId,
      name:
        state.draft.name === prevInitial.name
          ? nextInitial.name
          : state.draft.name,
      baseUrl:
        state.draft.baseUrl === prevInitial.baseUrl
          ? nextInitial.baseUrl
          : state.draft.baseUrl,
      envKey:
        state.draft.envKey === prevInitial.envKey
          ? nextInitial.envKey
          : state.draft.envKey,
      wireApi:
        state.draft.wireApi === prevInitial.wireApi
          ? nextInitial.wireApi
          : state.draft.wireApi,
      videoProtocol:
        state.draft.videoProtocol === prevInitial.videoProtocol
          ? nextInitial.videoProtocol
          : state.draft.videoProtocol,
      purpose:
        state.draft.purpose === prevInitial.purpose
          ? nextInitial.purpose
          : state.draft.purpose,
      contextWindowSize:
        state.draft.contextWindowSize === prevInitial.contextWindowSize
          ? nextInitial.contextWindowSize
          : state.draft.contextWindowSize,
    },
  };
}

function buildConfigurationPatch(
  baseline: DaemonModelConfiguration,
  draft: ProviderEditDraft,
  liveConfig: DaemonModelConfiguration = baseline,
): DaemonModelConfigurationPatch {
  const patch: DaemonModelConfigurationPatch = {};
  if (liveConfig.authType !== 'qwen-subscription') {
    const trimmedModelId = draft.modelId.trim();
    const initialModelId = baseline.modelId.trim();
    if (trimmedModelId !== initialModelId) {
      patch.modelId = trimmedModelId;
    }
  }

  const trimmedName = draft.name.trim();
  const initialName = (baseline.name ?? '').trim();
  if (trimmedName !== initialName) {
    patch.name = trimmedName || null;
  }

  const trimmedBaseUrl = draft.baseUrl.trim().replace(/\/$/, '');
  const initialBaseUrl = (baseline.baseUrl ?? '').trim().replace(/\/$/, '');
  if (trimmedBaseUrl !== initialBaseUrl) {
    patch.baseUrl = trimmedBaseUrl || null;
  }

  const trimmedEnvKey = draft.envKey.trim();
  const initialEnvKey = (baseline.envKey ?? '').trim();
  if (trimmedEnvKey !== initialEnvKey) {
    patch.envKey = trimmedEnvKey || null;
  }

  if (isOpenAiConfiguration(liveConfig)) {
    const initialWireApi = resolveInitialWireApi(baseline);
    if (draft.wireApi !== initialWireApi) {
      patch.wireApi = draft.wireApi;
    }
  }

  if (liveConfig.purpose !== 'realtime') {
    if (
      draft.purpose === 'video' &&
      draft.videoProtocol !== baseline.videoProtocol
    )
      patch.videoProtocol = draft.videoProtocol;
    const initialPurpose = resolveInitialPurpose(baseline);
    if (draft.purpose !== initialPurpose) {
      patch.purpose = draft.purpose;
    }
  }

  const nextWindow = draft.contextWindowSize.trim()
    ? Number(draft.contextWindowSize.trim())
    : null;
  const initialWindow = baseline.contextWindowSize ?? null;
  if (nextWindow !== initialWindow) {
    patch.contextWindowSize = nextWindow;
  }

  if (Object.keys(patch).length === 0) {
    patch.contextWindowSize = liveConfig.contextWindowSize ?? null;
  }
  return patch;
}

function sameAuthFamily(
  authType: string | undefined,
  target: string | undefined,
): boolean {
  if (authType === target) return true;
  if (!authType || !target) return false;
  const inOpenAiFamily = (value: string) =>
    value === 'openai' || value === 'openai-responses';
  return inOpenAiFamily(authType) && inOpenAiFamily(target);
}

export function ModelProviderEditDialog({
  open,
  editImmediately,
  onOpenChange,
  onRestoreFocus,
  onSavedKey,
  entry,
  busy,
  stale = false,
  onUpdateConfiguration,
  onUpdateContextWindow,
  onTestConnection: testConnection,
}: ModelProviderEditDialogProps) {
  const { t, language } = useI18n();
  const baseId = useId();
  const configuration = entry?.configuration;
  const configKey = configuration?.key;
  const [draftsByKey, setDraftsByKey] = useState<
    Record<string, ProviderEditDraftState>
  >(() =>
    editImmediately && configuration
      ? {
          [configuration.key]: {
            draft: createInitialDraft(configuration),
            baseline: configuration,
          },
        }
      : {},
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveNotice, setSaveNotice] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [externalChangeNoticeKey, setExternalChangeNoticeKey] = useState<
    string | null
  >(null);
  const [prevTarget, setPrevTarget] = useState<{
    open: boolean;
    key: string | undefined;
  }>({ open, key: configKey });
  const [testing, setTesting] = useState(false);
  const [probeResult, setProbeResult] = useState<
    DaemonModelConnectionTestResult | undefined
  >();
  const [probeError, setProbeError] = useState('');
  const [savedKeyOverride, setSavedKeyOverride] = useState<
    { forKey: string; nextKey: string } | undefined
  >();
  const probeTokenRef = useRef(0);
  const invalidateProbe = () => {
    probeTokenRef.current += 1;
    setTesting(false);
    setProbeResult(undefined);
    setProbeError('');
  };

  if (prevTarget.open !== open || prevTarget.key !== configKey) {
    const previousKey = prevTarget.key;
    const stayedOpen = prevTarget.open && open;
    setPrevTarget({ open, key: configKey });
    if (!open) {
      if (externalChangeNoticeKey !== null) setExternalChangeNoticeKey(null);
    } else if (
      stayedOpen &&
      previousKey &&
      configKey &&
      previousKey !== configKey &&
      configuration
    ) {
      const existing = draftsByKey[previousKey];
      if (
        existing &&
        !draftsByKey[configKey] &&
        sameAuthFamily(existing.baseline.authType, configuration.authType) &&
        (!existing.baseline.scope ||
          !configuration.scope ||
          existing.baseline.scope === configuration.scope)
      ) {
        setDraftsByKey((prev) => {
          const current = prev[previousKey];
          if (!current || prev[configKey]) return prev;
          const copy = { ...prev };
          delete copy[previousKey];
          copy[configKey] = {
            ...rebaseDraftForExternalUpdate(current, configuration),
            originKey: current.originKey ?? previousKey,
          };
          return copy;
        });
        if (!saving) {
          setExternalChangeNoticeKey(configKey);
        }
      }
    }
  }

  useEffect(() => {
    setSavedKeyOverride((prev) =>
      prev && configKey && prev.nextKey === configKey ? undefined : prev,
    );
    invalidateProbe();
    setSaveError('');
  }, [configKey]);

  useEffect(() => {
    if (!open) {
      invalidateProbe();
      setSaveError('');
    }
  }, [open]);

  const draftState = configKey ? draftsByKey[configKey] : undefined;
  const draft = draftState?.draft;
  const onTestConnection =
    configuration?.purpose === 'video' || draft?.purpose === 'video'
      ? undefined
      : testConnection;
  const setCurrentDraft = (
    updater: (
      prev: ProviderEditDraft | undefined,
    ) => ProviderEditDraft | undefined,
  ) => {
    if (!configKey || !configuration) return;
    setDraftsByKey((prev) => {
      const existing = prev[configKey];
      const nextValue = updater(existing?.draft);
      if (nextValue === undefined) {
        if (!(configKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[configKey];
        return copy;
      }
      return {
        ...prev,
        [configKey]: {
          draft: nextValue,
          baseline: existing?.baseline ?? configuration,
        },
      };
    });
  };

  const canEdit = Boolean(
    configuration && configuration.canEditContextWindow !== false,
  );
  const canEditFull = Boolean(canEdit && onUpdateConfiguration);
  const canEditModelId = Boolean(
    canEditFull && configuration?.authType !== 'qwen-subscription',
  );
  const canEditWindowOnly = Boolean(
    canEdit && !onUpdateConfiguration && onUpdateContextWindow,
  );
  const canEditAny = canEditFull || canEditWindowOnly;
  const activeKey =
    configKey && savedKeyOverride?.forKey === configKey
      ? savedKeyOverride.nextKey
      : configKey;
  const missingTarget = stale && activeKey === configKey;
  const activeNotice =
    saveNotice && (saveNotice.key === configKey || saveNotice.key === activeKey)
      ? saveNotice.message
      : '';
  const configLabel = configuration
    ? configuration.name || configuration.modelId
    : (entry?.name ?? '');
  const openAi = configuration ? isOpenAiConfiguration(configuration) : false;
  const displayBaseUrl = (entry?.baseUrl ?? configuration?.baseUrl)?.split(
    /[?#]/,
  )[0];
  const displayEnvKey = entry?.envKey ?? configuration?.envKey;
  const displayWireApi =
    configuration && openAi ? resolveInitialWireApi(configuration) : undefined;

  const hasUnsavedConnectionEdits = Boolean(
    configuration &&
      draft &&
      canEditFull &&
      ((canEditModelId &&
        draft.modelId.trim() !== configuration.modelId.trim()) ||
        draft.baseUrl.trim().replace(/\/$/, '') !==
          (configuration.baseUrl ?? '').trim().replace(/\/$/, '') ||
        draft.envKey.trim() !== (configuration.envKey ?? '').trim() ||
        (openAi && draft.wireApi !== resolveInitialWireApi(configuration))),
  );

  const modelIdError =
    draft &&
    canEditModelId &&
    draft.modelId.trim() !== draftState.baseline.modelId.trim()
      ? getModelIdErrorKey(draft.modelId)
      : undefined;
  const modelIdValid = !modelIdError;
  const baseUrlValid =
    !draft || !canEditFull || isValidBaseUrlInput(draft.baseUrl);
  const envKeyValid =
    !draft ||
    !canEditFull ||
    draft.envKey.trim() === (configuration?.envKey ?? '').trim() ||
    isValidEnvKeyInput(draft.envKey);
  const windowValid =
    !draft || isValidContextWindowInput(draft.contextWindowSize);
  const voiceWireValid = !(
    draft &&
    canEditFull &&
    configuration &&
    openAi &&
    configuration.purpose !== 'realtime' &&
    draft.purpose === 'voice' &&
    draft.wireApi === 'responses'
  );
  const patch =
    canEditFull && configuration && draft
      ? buildConfigurationPatch(
          draftState?.baseline ?? configuration,
          draft,
          configuration,
        )
      : undefined;
  const formValid =
    !missingTarget &&
    modelIdValid &&
    baseUrlValid &&
    envKeyValid &&
    windowValid &&
    voiceWireValid &&
    (!patch || Object.keys(patch).length > 0);

  const startEditing = () => {
    if (!configuration) return;
    setDraftsByKey((prev) => ({
      ...prev,
      [configuration.key]: {
        draft: createInitialDraft(configuration),
        baseline: configuration,
      },
    }));
    setSaveError('');
    setSaveNotice(null);
    setExternalChangeNoticeKey(null);
  };

  const handleTestConnection = () => {
    if (
      missingTarget ||
      !onTestConnection ||
      !activeKey ||
      testing ||
      saving ||
      busy ||
      hasUnsavedConnectionEdits
    ) {
      return;
    }
    const token = ++probeTokenRef.current;
    setTesting(true);
    setProbeResult(undefined);
    setProbeError('');
    onTestConnection(activeKey)
      .then((result) => {
        if (probeTokenRef.current !== token) return;
        setProbeResult(result);
      })
      .catch((err: unknown) => {
        if (probeTokenRef.current !== token) return;
        setProbeError(
          err instanceof Error ? err.message : t('settings.models.testFailed'),
        );
      })
      .finally(() => {
        if (probeTokenRef.current === token) setTesting(false);
      });
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !configuration ||
      !draft ||
      !activeKey ||
      !formValid ||
      saving ||
      busy
    ) {
      return;
    }
    setSaving(true);
    setSaveError('');
    const submittedKey = configuration.key;
    const request =
      onUpdateConfiguration && patch
        ? onUpdateConfiguration(activeKey, patch)
        : onUpdateContextWindow!(
            activeKey,
            draft.contextWindowSize.trim()
              ? Number(draft.contextWindowSize.trim())
              : null,
          );
    request
      .then((result) => {
        if (editImmediately) {
          onOpenChange(false);
          return;
        }
        const nextKey = result.key ?? activeKey;
        const savedModelId = patch?.modelId;
        if (result.key && result.key !== submittedKey) {
          setSavedKeyOverride({ forKey: submittedKey, nextKey: result.key });
        }
        if (nextKey) {
          onSavedKey?.(nextKey, savedModelId);
        }
        setDraftsByKey((prev) => {
          const copy = { ...prev };
          delete copy[submittedKey];
          if (nextKey !== submittedKey) delete copy[nextKey];
          for (const [entryKey, entryState] of Object.entries(copy)) {
            if (entryState.originKey === submittedKey) {
              delete copy[entryKey];
            }
          }
          return copy;
        });
        setExternalChangeNoticeKey(null);
        setProbeResult(undefined);
        setProbeError('');
        setSaveNotice({
          key: nextKey,
          message:
            result.runtimeSync?.status === 'failed'
              ? t('settings.models.runtimeSyncFailed')
              : result.requiresRestart
                ? t('settings.models.windowSaved')
                : t('settings.models.saved'),
        });
      })
      .catch((err: unknown) => {
        setSaveError(
          err instanceof Error ? err.message : t('settings.models.saveFailed'),
        );
      })
      .finally(() => setSaving(false));
  };

  const probeFeedback = probeError ? (
    <div role="alert" className={styles.probeError}>
      {t('settings.models.testFailed')}: {probeError}
    </div>
  ) : probeResult ? (
    probeResult.ok ? (
      <div role="status" className={styles.probeSuccess}>
        {t('settings.models.testConnected', {
          ...(probeResult.latencyMs !== undefined
            ? { latencyMs: probeResult.latencyMs }
            : {}),
        })}
      </div>
    ) : (
      <div role="alert" className={styles.probeError}>
        {t('settings.models.testFailed')}: {probeResult.message}
        {probeResult.latencyMs !== undefined
          ? ` (${probeResult.latencyMs} ms)`
          : ''}
      </div>
    )
  ) : null;

  const envKeyField = draft && (
    <Field>
      <FieldLabel htmlFor={`${baseId}-env-key`}>
        {t('settings.models.credentialEnv')}
      </FieldLabel>
      <Input
        id={`${baseId}-env-key`}
        dir="ltr"
        value={draft.envKey}
        placeholder="OPENAI_API_KEY"
        disabled={saving || busy}
        aria-invalid={!envKeyValid}
        aria-describedby={envKeyValid ? undefined : `${baseId}-env-key-error`}
        onChange={(event) => {
          invalidateProbe();
          setCurrentDraft((prev) =>
            prev ? { ...prev, envKey: event.target.value } : prev,
          );
        }}
      />
      {!envKeyValid && (
        <FieldDescription id={`${baseId}-env-key-error`}>
          {t(
            draft.envKey.trim().length > MAX_ENV_KEY_LENGTH
              ? 'settings.models.envKeyTooLong'
              : 'settings.models.invalidEnvKey',
          )}
        </FieldDescription>
      )}
    </Field>
  );
  const wireApiField = draft && openAi && (
    <Field>
      <FieldLabel htmlFor={`${baseId}-wire-api`}>
        {t('settings.models.wireApi')}
      </FieldLabel>
      <select
        id={`${baseId}-wire-api`}
        className={styles.select}
        value={draft.wireApi}
        disabled={saving || busy}
        onChange={(event) => {
          invalidateProbe();
          setCurrentDraft((prev) =>
            prev
              ? {
                  ...prev,
                  wireApi: event.target.value as DaemonModelWireApi,
                }
              : prev,
          );
        }}
      >
        <option value="chat-completions">
          {t('settings.models.wireApi.chatCompletions')}
        </option>
        <option value="responses">
          {t('settings.models.wireApi.responses')}
        </option>
      </select>
    </Field>
  );
  const windowField = draft && (
    <Field>
      <FieldLabel htmlFor={`${baseId}-window`}>
        {t('settings.models.editWindow')}
      </FieldLabel>
      <Input
        id={`${baseId}-window`}
        value={draft.contextWindowSize}
        inputMode="numeric"
        placeholder={t('common.auto')}
        disabled={saving || busy}
        aria-invalid={!windowValid}
        aria-describedby={`${baseId}-window-hint`}
        onChange={(event) =>
          setCurrentDraft((prev) =>
            prev ? { ...prev, contextWindowSize: event.target.value } : prev,
          )
        }
      />
      <FieldDescription id={`${baseId}-window-hint`}>
        {windowValid
          ? t('settings.models.windowHint')
          : t('auth.advanced.tokenLimitInvalid', {
              field: t('auth.advanced.contextWindow'),
            })}
      </FieldDescription>
    </Field>
  );

  return (
    <Dialog open={open && entry !== undefined} onOpenChange={onOpenChange}>
      {entry && (
        <DialogContent
          className={`min-w-0 grid-cols-[minmax(0,1fr)] sm:max-w-[min(45rem,calc(100%-2rem))] ${draft ? 'grid-rows-[auto_minmax(0,1fr)]' : ''}`}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onRestoreFocus?.();
          }}
        >
          <DialogHeader className="pe-6">
            <DialogTitle>
              {t('settings.models.providerConfiguration')}
            </DialogTitle>
            <DialogDescription className="break-all">
              {draft ? entry.modelId : entry.name}
              {draft && configuration?.scope && (
                <>
                  {' '}
                  ·{' '}
                  {t(
                    configuration.scope === 'workspace'
                      ? 'settings.modelPreferences.source.workspace'
                      : 'settings.modelPreferences.source.user',
                  )}
                </>
              )}
            </DialogDescription>
          </DialogHeader>

          {missingTarget && !saving && !saveError && (
            <p role="status" className={styles.probeHint}>
              {t('settings.modelPreferences.catalogChanged')}
            </p>
          )}
          {!draft && (
            <div className={styles.summary}>
              <span>
                <bdi className={styles.modelId} dir="ltr">
                  {entry.modelId}
                </bdi>
                {entry.details.map((detail) => ` · ${detail}`)}
              </span>
              {entry.description && <span>{entry.description}</span>}
              {displayBaseUrl && (
                <span>
                  {t('settings.models.endpoint')}{' '}
                  <bdi className={styles.modelBaseUrl} dir="ltr">
                    {displayBaseUrl}
                  </bdi>
                </span>
              )}
              {displayEnvKey && (
                <span>
                  {t('settings.models.credentialEnv')}{' '}
                  <code>{displayEnvKey}</code>
                </span>
              )}
              {configuration?.purpose === 'video' ? (
                <span>
                  {t('auth.videoProtocol')}{' '}
                  {configuration.videoProtocol === 'openai-videos'
                    ? 'OpenAI-compatible Videos'
                    : configuration.videoProtocol === 'dashscope-video'
                      ? 'DashScope Video'
                      : t('model.notSet')}
                </span>
              ) : (
                displayWireApi && (
                  <span>
                    {t('settings.models.wireApi')}{' '}
                    {formatWireApiLabel(t, displayWireApi)}
                  </span>
                )
              )}
              {configuration?.scope && (
                <span>
                  {t('settings.models.scope')}{' '}
                  {t(
                    configuration.scope === 'workspace'
                      ? 'settings.modelPreferences.source.workspace'
                      : 'settings.modelPreferences.source.user',
                  )}
                </span>
              )}
              {configuration && configuration.purpose !== 'chat' && (
                <span>{formatPurposeLabel(t, configuration.purpose)}</span>
              )}
              {configuration?.canEditContextWindow === false && (
                <span>{t('settings.models.ambiguousWindow')}</span>
              )}
            </div>
          )}

          {configuration && draft === undefined && (
            <>
              {canEditAny && (
                <div className={styles.windowLimit}>
                  <span>
                    {t('settings.models.editWindow')}{' '}
                    {configuration.contextWindowSize?.toLocaleString(
                      language,
                    ) ?? t('common.auto')}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={missingTarget || busy}
                    aria-label={`${t('settings.models.editWindow')} ${configLabel}`}
                    onClick={startEditing}
                  >
                    {t('settings.models.edit')}
                  </Button>
                  {activeNotice && (
                    <span role="status" className={styles.windowNotice}>
                      {activeNotice}
                    </span>
                  )}
                </div>
              )}

              {(canEditFull || (canEdit && onTestConnection)) && (
                <div className={styles.actionRow}>
                  {canEditFull && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={missingTarget || busy || testing}
                      onClick={startEditing}
                    >
                      {t('settings.models.editConfiguration')}
                    </Button>
                  )}
                  {canEdit && onTestConnection && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={missingTarget || busy || testing}
                      onClick={handleTestConnection}
                    >
                      {testing
                        ? t('settings.models.testingConnection')
                        : t('settings.models.testConnection')}
                    </Button>
                  )}
                </div>
              )}
              {canEdit && probeFeedback}
            </>
          )}

          {canEditAny && configuration && draft !== undefined && (
            <form className={styles.form} onSubmit={handleSubmit}>
              {canEditFull && (
                <>
                  <Field>
                    <FieldLabel htmlFor={`${baseId}-model-id`}>
                      {t('settings.models.modelId')}
                    </FieldLabel>
                    <Input
                      id={`${baseId}-model-id`}
                      dir="ltr"
                      className={styles.modelId}
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                      value={draft.modelId}
                      disabled={!canEditModelId || saving || busy}
                      aria-invalid={!modelIdValid}
                      aria-describedby={
                        [
                          modelIdValid ? undefined : `${baseId}-model-id-error`,
                          canEditFull && !canEditModelId
                            ? `${baseId}-model-id-locked`
                            : undefined,
                        ]
                          .filter(Boolean)
                          .join(' ') || undefined
                      }
                      onChange={(event) => {
                        invalidateProbe();
                        setCurrentDraft((prev) =>
                          prev
                            ? { ...prev, modelId: event.target.value }
                            : prev,
                        );
                      }}
                    />
                    {modelIdError && (
                      <FieldDescription id={`${baseId}-model-id-error`}>
                        {t(modelIdError)}
                      </FieldDescription>
                    )}
                    {canEditFull && !canEditModelId && (
                      <FieldDescription id={`${baseId}-model-id-locked`}>
                        {t('settings.models.modelIdSubscriptionLocked')}
                      </FieldDescription>
                    )}
                  </Field>

                  <Field>
                    <FieldLabel htmlFor={`${baseId}-name`}>
                      {t('settings.models.displayName')}
                    </FieldLabel>
                    <Input
                      id={`${baseId}-name`}
                      value={draft.name}
                      placeholder={configuration.modelId}
                      disabled={saving || busy}
                      onChange={(event) =>
                        setCurrentDraft((prev) =>
                          prev ? { ...prev, name: event.target.value } : prev,
                        )
                      }
                    />
                  </Field>

                  <div className={styles.fieldRow}>
                    {draft.purpose !== 'video' && wireApiField}
                    {configuration.purpose !== 'realtime' && (
                      <Field>
                        <FieldLabel htmlFor={`${baseId}-purpose`}>
                          {t('settings.models.purpose')}
                        </FieldLabel>
                        <select
                          id={`${baseId}-purpose`}
                          className={styles.select}
                          value={draft.purpose}
                          disabled={saving || busy}
                          aria-invalid={!voiceWireValid}
                          onChange={(event) =>
                            setCurrentDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    purpose: event.target
                                      .value as DaemonModelEditablePurpose,
                                  }
                                : prev,
                            )
                          }
                        >
                          {EDITABLE_PURPOSES.map((purpose) => (
                            <option key={purpose} value={purpose}>
                              {formatPurposeLabel(t, purpose)}
                            </option>
                          ))}
                        </select>
                      </Field>
                    )}
                    {draft.purpose === 'video' && (
                      <Field>
                        <FieldLabel>{t('auth.videoProtocol')}</FieldLabel>
                        <select
                          aria-label={t('auth.videoProtocol')}
                          className={styles.select}
                          value={draft.videoProtocol}
                          disabled={saving || busy}
                          onChange={(event) => {
                            const videoProtocol = event.target
                              .value as ProviderEditDraft['videoProtocol'];
                            setCurrentDraft((prev) =>
                              prev ? { ...prev, videoProtocol } : prev,
                            );
                          }}
                        >
                          <option value="dashscope-video">
                            DashScope Video
                          </option>
                          <option value="openai-videos">
                            OpenAI-compatible Videos
                          </option>
                        </select>
                      </Field>
                    )}
                  </div>

                  <Field>
                    <FieldLabel htmlFor={`${baseId}-base-url`}>
                      {t('settings.models.endpoint')}
                    </FieldLabel>
                    <Input
                      id={`${baseId}-base-url`}
                      type="url"
                      dir="ltr"
                      value={draft.baseUrl}
                      placeholder={
                        draft.purpose === 'video' &&
                        draft.videoProtocol === 'dashscope-video'
                          ? 'https://example.com/api/v1'
                          : 'https://api.openai.com/v1'
                      }
                      disabled={saving || busy}
                      aria-invalid={!baseUrlValid}
                      aria-describedby={
                        !baseUrlValid
                          ? `${baseId}-base-url-error`
                          : draft.purpose === 'video'
                            ? `${baseId}-video-base-hint`
                            : undefined
                      }
                      onChange={(event) => {
                        invalidateProbe();
                        setCurrentDraft((prev) =>
                          prev
                            ? { ...prev, baseUrl: event.target.value }
                            : prev,
                        );
                      }}
                    />
                    {draft.purpose === 'video' && (
                      <VideoEndpointHint
                        id={`${baseId}-video-base-hint`}
                        protocol={draft.videoProtocol}
                        baseUrl={draft.baseUrl}
                      />
                    )}
                    {!baseUrlValid && (
                      <FieldDescription id={`${baseId}-base-url-error`}>
                        {t('settings.models.invalidBaseUrl')}
                      </FieldDescription>
                    )}
                  </Field>

                  {!voiceWireValid && (
                    <p role="alert" className={styles.probeError}>
                      {t('settings.models.invalidVoiceWireApi')}
                    </p>
                  )}
                </>
              )}

              {canEditFull && draft.purpose === 'video' ? (
                <details className={styles.advanced}>
                  <summary
                    className={
                      !envKeyValid || !windowValid
                        ? 'text-destructive'
                        : undefined
                    }
                  >
                    {t('settings.models.advanced')}
                    {draft.envKey && draft.envKey === configuration.envKey && (
                      <span className="ms-2 text-xs font-normal text-muted-foreground">
                        {t('settings.models.savedReference')}
                      </span>
                    )}
                  </summary>
                  {envKeyField}
                  <div className={styles.fieldRow}>
                    {wireApiField}
                    {windowField}
                  </div>
                </details>
              ) : (
                <>
                  {canEditFull && envKeyField}
                  {windowField}
                </>
              )}

              <div className={styles.footer}>
                {externalChangeNoticeKey === configKey && (
                  <p role="status" className={styles.probeHint}>
                    {t('settings.models.externalChangeNotice')}
                  </p>
                )}

                {saveError && (
                  <p
                    role="alert"
                    className="text-sm text-destructive wrap-anywhere"
                  >
                    {saveError}
                  </p>
                )}

                <div className={styles.actionRow}>
                  <Button
                    type="submit"
                    size="sm"
                    aria-label={`${t('common.save')} ${configLabel}`}
                    disabled={!formValid || saving || busy}
                  >
                    {t('common.save')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={saving || busy}
                    aria-label={`${t('settings.models.cancel')} ${configLabel}`}
                    onClick={() => {
                      if (editImmediately) return onOpenChange(false);
                      setExternalChangeNoticeKey(null);
                      setCurrentDraft(() => undefined);
                      setSaveError('');
                    }}
                  >
                    {t('settings.models.cancel')}
                  </Button>
                  {onTestConnection && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        missingTarget ||
                        busy ||
                        saving ||
                        testing ||
                        hasUnsavedConnectionEdits
                      }
                      onClick={handleTestConnection}
                    >
                      {testing
                        ? t('settings.models.testingConnection')
                        : t('settings.models.testConnection')}
                    </Button>
                  )}
                </div>
              </div>
              {hasUnsavedConnectionEdits && onTestConnection && (
                <p className={styles.probeHint}>
                  {t('settings.models.testSaveFirst')}
                </p>
              )}

              {probeFeedback}
            </form>
          )}
        </DialogContent>
      )}
    </Dialog>
  );
}
