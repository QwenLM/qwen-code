/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import process from 'node:process';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box, Text } from 'ink';
import type {
  AvailableModel as CoreAvailableModel,
  Config,
  ContentGeneratorConfig,
  InputModalities,
} from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  buildModelIdContext,
  resolveModelId,
} from '@qwen-code/qwen-code-core/utils/modelId.js';
import { ModelSlashCommandEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { logModelSlashCommand } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { MAINLINE_CODER_MODEL } from '@qwen-code/qwen-code-core/config/models.js';
import { isImageCapable } from '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js';
import { listVideoGenerationModels } from '@qwen-code/qwen-code-core/models/video-generation-capability.js';
import { isImageGenerationCapable } from '@qwen-code/qwen-code-core/models/image-generation-capability.js';
import { parseVisionModelSetting } from '@qwen-code/qwen-code-core/config/config.js';
import { SettingScope } from '../../config/settings.js';
import { useModelSearch } from '../hooks/use-model-search.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { getInteractiveSurfaceBg } from '../utils/surface-color.js';
import { themeManager } from '../themes/theme-manager.js';
import { DescriptiveRadioButtonSelect } from './shared/DescriptiveRadioButtonSelect.js';
import { DialogFrame } from './shared/DialogFrame.js';
import { MouseTarget } from './shared/MouseTarget.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import {
  applyGenerationModel,
  buildModelSelectionKey,
  encodeAuxModelSelector,
  encodeGenerationModelSelector,
  parseModelSelectionKey,
  resolveModelPersistScope as resolvePersistScope,
} from '../models/model-selection.js';
import { switchPrimaryModel } from '../models/primary-model-switch.js';
import { t } from '../../i18n/index.js';
import { publicProviderBaseUrl } from '../../utils/acpModelUtils.js';
import {
  filterModelEntriesForDisplay,
  sortModelEntriesForDisplay,
} from '../../utils/model-display-order.js';
import { useSubscriptionSignedIn } from '../hooks/use-subscription-command-visibility.js';
import {
  isSubscriptionSceneModel,
  refreshSubscriptionCatalog,
} from '../../utils/refresh-subscription-catalog.js';
import {
  persistSubscriptionModel,
  prepareSubscriptionModelPersistence,
} from '../../config/subscription-model-persistence.js';
import {
  findUnregisteredAllowlistDrop,
  formatAuxModelSelectorForDisplay,
} from '../../utils/aux-model-selector.js';
import {
  formatUnsupportedVoiceModelMessage,
  isSelectableVoiceModel,
  findVoiceModels,
  getVoiceModelSelector,
} from '../voice/voice-model.js';
import type { HistoryItemWithoutId } from '../types.js';
import {
  allowsFastOnlyAdvisorModel,
  checkAdvisorModelAvailability,
  isAdvisorModelEligible,
} from '../../config/advisor-model.js';
function formatModalities(modalities?: InputModalities): string {
  if (!modalities) return t('text-only');
  const parts: string[] = [];
  if (modalities.image) parts.push(t('image'));
  if (modalities.pdf) parts.push(t('pdf'));
  if (modalities.audio) parts.push(t('audio'));
  if (modalities.video) parts.push(t('video'));
  if (parts.length === 0) return t('text-only');
  return `${t('text')} · ${parts.join(' · ')}`;
}

export { encodeAuxModelSelector };

interface ModelDialogProps {
  onClose: () => void;
  isFastModelMode?: boolean;
  isAdvisorModelMode?: boolean;
  isVoiceModelMode?: boolean;
  isVisionModelMode?: boolean;
  isCompactionModelMode?: boolean;
  isImageModelMode?: boolean;
  isVideoModelMode?: boolean;
  /** Override which settings scope to persist the selection to. */
  persistScope?: 'workspace' | 'user';
  availableTerminalHeight?: number;
}

const MAX_MODEL_ITEMS_TO_SHOW = 18;
// Non-list dialog chrome to reserve when capping visible model rows: outer
// round border (2) + outer padding (2) + title (1) + search row + gap (2) +
// compact 2-row metadata panel + gap (3) + footer gap and hint text (2).
const MODEL_DIALOG_FIXED_ROWS = 12;
const MODEL_OPTION_ROW_HEIGHT = 1;
const MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION = 2;
const ADVISOR_OFF_OPTION = '$advisor-off';

function formatCompactContextWindow(size?: number): string {
  if (!size) return `(${t('unknown')} context)`;
  if (size >= 1_000_000) {
    const m = size / 1_000_000;
    const rounded = Math.round(m);
    const label = Math.abs(m - rounded) < 0.06 ? rounded : Number(m.toFixed(1));
    return `${label}M context`;
  }
  if (size >= 1_000) {
    return `${Math.round(size / 1_000)}K context`;
  }
  return `${size} context`;
}

function maskApiKey(apiKey: string | undefined): string {
  if (!apiKey) return `(${t('not set')})`;
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return `(${t('not set')})`;
  if (trimmed.length <= 6) return '***';
  const head = trimmed.slice(0, 3);
  const tail = trimmed.slice(-4);
  return `${head}…${tail}`;
}

/**
 * Workspace settings are shareable (`<project>/.qwen/settings.json` gets
 * committed), so only a provably public endpoint may be persisted there;
 * otherwise drop just the `\0baseUrl` disambiguator, matching the policy in
 * serve/routes/workspace-models.ts. `publicProviderBaseUrl` is the fail-closed
 * of the two URL predicates — it also rejects query/hash secrets — and a kept
 * URL stays byte-identical, which `Config.pinnedAuxEndpoint` requires. User
 * scope is never rewritten. Parity: ui/opentui/dialog-data.ts.
 */
function shareableAuxSelector(selector: string, scope: SettingScope): string {
  if (scope !== SettingScope.Workspace) return selector;
  const sep = selector.indexOf('\0');
  if (sep === -1) return selector;
  const endpoint = selector.slice(sep + 1);
  return publicProviderBaseUrl(endpoint) === endpoint
    ? selector
    : selector.slice(0, sep);
}

/** Disclose that the disambiguator stayed out of the shared settings file. */
function endpointNotSavedNote(selector: string, persisted: string): string {
  return selector === persisted
    ? ''
    : t(' (endpoint not saved: project settings are shared)');
}

function persistModelSelection(
  settings: ReturnType<typeof useSettings>,
  modelId: string,
  baseUrl?: string,
  persistScope?: 'workspace' | 'user',
): void {
  const scope = resolvePersistScope(settings, persistScope);
  settings.setValue(scope, 'model.name', modelId);
  // Persist the paired baseUrl so the correct provider is restored on next
  // launch when multiple providers share the same model id. When the selection
  // has no baseUrl, write an empty-string tombstone (not undefined): undefined
  // is dropped from JSON, so it would not override a stale model.baseUrl left
  // in a lower-priority scope, whereas '' is a present value that does.
  settings.setValue(scope, 'model.baseUrl', baseUrl ?? '');
}

function persistAuthTypeSelection(
  settings: ReturnType<typeof useSettings>,
  authType: AuthType,
  persistScope?: 'workspace' | 'user',
): void {
  const scope = resolvePersistScope(settings, persistScope);
  settings.setValue(scope, 'security.auth.selectedType', authType);
}

function hydrateApiKeyEnvFromSettings(
  settings: ReturnType<typeof useSettings>,
  envKey: string | undefined,
): void {
  if (!envKey || process.env[envKey]) {
    return;
  }
  const settingsEnvValue = (
    settings?.merged?.env as Record<string, unknown> | undefined
  )?.[envKey];
  if (
    typeof settingsEnvValue === 'string' &&
    settingsEnvValue.trim().length > 0
  ) {
    process.env[envKey] = settingsEnvValue;
  }
}

interface HandleModelSwitchSuccessParams {
  config: Config;
  settings: ReturnType<typeof useSettings>;
  uiState: UIState | null;
  after: ContentGeneratorConfig | undefined;
  effectiveAuthType: AuthType | undefined;
  effectiveModelId: string;
  effectiveBaseUrl: string | undefined;
  providerLabel?: string;
  isRuntime: boolean;
  persistScope?: 'workspace' | 'user';
}

function handleModelSwitchSuccess({
  config,
  settings,
  uiState,
  after,
  effectiveAuthType,
  effectiveModelId,
  effectiveBaseUrl,
  providerLabel,
  isRuntime,
  persistScope,
}: HandleModelSwitchSuccessParams): void {
  if (effectiveAuthType) {
    persistSubscriptionModel(
      settings,
      config,
      `${effectiveAuthType}:${effectiveModelId}`,
      resolvePersistScope(settings, persistScope),
    );
  }
  persistModelSelection(
    settings,
    effectiveModelId,
    effectiveBaseUrl,
    persistScope,
  );
  if (effectiveAuthType) {
    persistAuthTypeSelection(settings, effectiveAuthType, persistScope);
  }

  const baseUrl = after?.baseUrl ?? t('(default)');
  const maskedKey = maskApiKey(after?.apiKey);
  const scopeSuffix =
    persistScope === 'workspace'
      ? t(' (this project)')
      : persistScope === 'user'
        ? t(' (global)')
        : '';
  const providerLine =
    providerLabel &&
    providerLabel.toLowerCase() !==
      String(effectiveAuthType ?? '').toLowerCase()
      ? `Provider: ${providerLabel}\n`
      : '';
  const feedbackItem = {
    type: 'info' as const,
    text:
      effectiveAuthType === AuthType.QWEN_SUBSCRIPTION
        ? t('Model: {{model}}', { model: effectiveModelId }) + scopeSuffix
        : `authType: ${effectiveAuthType ?? `(${t('none')})`}` +
          `\n` +
          `Using ${isRuntime ? 'runtime ' : ''}model: ${effectiveModelId}${scopeSuffix}` +
          `\n` +
          providerLine +
          `Base URL: ${baseUrl}` +
          `\n` +
          `API key: ${maskedKey}`,
  };
  uiState?.historyManager.addItem(feedbackItem, Date.now());
  config.getChatRecordingService?.()?.recordSlashCommand({
    phase: 'result',
    rawCommand: '/model',
    outputHistoryItems: [feedbackItem],
  });
}

export function ModelDialog({
  onClose,
  isFastModelMode,
  isAdvisorModelMode,
  isVoiceModelMode,
  isVisionModelMode,
  isCompactionModelMode,
  isImageModelMode,
  isVideoModelMode,
  persistScope,
  availableTerminalHeight,
}: ModelDialogProps): React.JSX.Element {
  const config = useContext(ConfigContext);
  const uiState = useContext(UIStateContext);
  const settings = useSettings();
  const subscriptionSignedIn = useSubscriptionSignedIn();

  // Local error state for displaying errors within the dialog
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [highlightedValue, setHighlightedValue] = useState<string | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const isGenerationMode = isVideoModelMode || isImageModelMode;
  const scene = isVideoModelMode
    ? 'video'
    : isImageModelMode
      ? 'image'
      : isVoiceModelMode
        ? 'voice'
        : isFastModelMode
          ? 'fast'
          : isVisionModelMode
            ? 'vision'
            : isCompactionModelMode
              ? 'compaction'
              : undefined;
  useEffect(() => {
    if (!config || !subscriptionSignedIn) return;
    const controller = new AbortController();
    void refreshSubscriptionCatalog(
      config,
      scene !== undefined,
      controller.signal,
    )
      .then((warning) => {
        if (controller.signal.aborted) return;
        if (warning) setErrorMessage(warning);
        setCatalogRevision((value) => value + 1);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [config, subscriptionSignedIn, scene]);

  const authType = config?.getAuthType();

  const availableModelEntries = useMemo(() => {
    // The Config identity stays stable when its catalog changes.
    void catalogRevision;
    const allModels: CoreAvailableModel[] = !config
      ? []
      : isVideoModelMode
        ? listVideoGenerationModels(
            config.getModelProvidersConfig(),
            config.getProviderProtocolConfig(),
          )
        : config.getAllConfiguredModels();
    const advisorModel = config?.getAdvisorModel?.();
    const advisorContext = config ? buildModelIdContext(config) : {};
    let advisorSelector: ReturnType<typeof resolveModelId> | undefined;
    if (isAdvisorModelMode && advisorModel) {
      try {
        advisorSelector = resolveModelId(
          advisorModel.split('\0')[0],
          advisorContext,
        );
      } catch {
        advisorSelector = undefined;
      }
    }
    const allowAdvisorFastOnly = allowsFastOnlyAdvisorModel(
      advisorModel,
      advisorSelector,
      advisorContext,
    );

    // Separate runtime models from registry models
    const runtimeModels = isImageModelMode
      ? []
      : allModels.filter(
          (m) =>
            m.isRuntimeModel &&
            (!isAdvisorModelMode ||
              isAdvisorModelEligible(m, allowAdvisorFastOnly)),
        );
    const registryModels = allModels.filter((m) => {
      if (!isSubscriptionSceneModel(m, scene, config)) return false;
      if (isVideoModelMode) return true;
      const advisorModelSelector = `${m.authType}:${m.id}\0${m.registryBaseUrl ?? ''}`;
      const isAvailableAdvisorModel =
        !isAdvisorModelMode ||
        (config !== undefined &&
          checkAdvisorModelAvailability(config, advisorModelSelector)
            .available);
      const isSelectableGenerationModel = isImageModelMode
        ? isImageGenerationCapable(m) &&
          config?.resolveImageGenerationModel(
            encodeAuxModelSelector(
              buildModelSelectionKey(m.authType, m.id, m.baseUrl),
            ),
          ) !== undefined
        : m.imageOnly !== true;
      return (
        !m.isRuntimeModel &&
        (m.authType !== AuthType.QWEN_OAUTH ||
          authType === AuthType.QWEN_OAUTH) &&
        isSelectableGenerationModel &&
        (isFastModelMode ||
          (isAdvisorModelMode && isAvailableAdvisorModel) ||
          !m.fastOnly) &&
        (isVoiceModelMode || !m.voiceOnly) &&
        (isVisionModelMode || isImageModelMode || !m.visionOnly) &&
        (!isAdvisorModelMode ||
          (isAvailableAdvisorModel &&
            isAdvisorModelEligible(m, allowAdvisorFastOnly)))
      );
    });

    // Group registry models by authType
    const sceneIds = scene
      ? config?.getSubscriptionModelIds?.(scene)
      : undefined;
    if (sceneIds)
      registryModels.sort((left, right) =>
        left.authType === AuthType.QWEN_SUBSCRIPTION &&
        right.authType === AuthType.QWEN_SUBSCRIPTION
          ? sceneIds.indexOf(left.id) - sceneIds.indexOf(right.id)
          : 0,
      );
    const modelsByAuthTypeMap = new Map<AuthType, CoreAvailableModel[]>();
    for (const model of registryModels) {
      const authType = model.authType;
      if (!modelsByAuthTypeMap.has(authType)) {
        modelsByAuthTypeMap.set(authType, []);
      }
      modelsByAuthTypeMap.get(authType)!.push(model);
    }

    // Fixed order: qwen-oauth first, then others in a stable order
    const authTypeOrder: AuthType[] = [
      AuthType.QWEN_OAUTH,
      AuthType.QWEN_SUBSCRIPTION,
      AuthType.USE_OPENAI,
      AuthType.USE_OPENAI_RESPONSES,
      AuthType.USE_ANTHROPIC,
      AuthType.USE_GEMINI,
      AuthType.USE_VERTEX_AI,
    ];

    // Filter to only include authTypes that have registry models and maintain order
    const availableAuthTypes = new Set(modelsByAuthTypeMap.keys());
    const orderedAuthTypes = authTypeOrder.filter((t) =>
      availableAuthTypes.has(t),
    );

    // Build ordered list: runtime models first, then registry models grouped by authType
    const result: Array<{
      authType: AuthType;
      model: CoreAvailableModel;
      isRuntime?: boolean;
      snapshotId?: string;
    }> = [];

    // Add all runtime models first
    for (const runtimeModel of runtimeModels) {
      result.push({
        authType: runtimeModel.authType,
        model: runtimeModel,
        isRuntime: true,
        snapshotId: runtimeModel.runtimeSnapshotId,
      });
    }

    // Add registry models grouped by authType
    for (const t of orderedAuthTypes) {
      for (const model of modelsByAuthTypeMap.get(t) ?? []) {
        result.push({ authType: t, model, isRuntime: false });
      }
    }

    const visibleEntries = filterModelEntriesForDisplay(
      result,
      subscriptionSignedIn,
    );
    return isFastModelMode ||
      isAdvisorModelMode ||
      isVoiceModelMode ||
      isVisionModelMode ||
      isCompactionModelMode ||
      isGenerationMode
      ? visibleEntries
      : sortModelEntriesForDisplay(visibleEntries);
  }, [
    authType,
    scene,
    catalogRevision,
    subscriptionSignedIn,
    config,
    isFastModelMode,
    isAdvisorModelMode,
    isGenerationMode,
    isImageModelMode,
    isVideoModelMode,
    isVoiceModelMode,
    isVisionModelMode,
    isCompactionModelMode,
  ]);

  const {
    searchQuery,
    searching,
    matches,
    handleKey,
    enterSearch,
    exitSearch,
    ignoreListKey,
    hint,
    footer,
  } = useModelSearch();
  const MODEL_OPTIONS = useMemo(() => {
    const filteredEntries = availableModelEntries.filter(
      ({ model, authType }) => matches(model.id, model.label, authType),
    );
    const options = filteredEntries.map(
      ({ authType: t2, model, isRuntime, snapshotId }) => {
        const value =
          isRuntime && snapshotId
            ? snapshotId
            : buildModelSelectionKey(
                t2,
                model.id,
                isAdvisorModelMode ? model.registryBaseUrl : model.baseUrl,
              );

        const isQwenOAuth = t2 === AuthType.QWEN_OAUTH;
        const bracketMatch = model.label.match(/^\[([^\]]+)\]\s*(.+)$/);
        const providerTag = bracketMatch?.[1]?.trim();
        const primaryName = bracketMatch?.[2]?.trim() || model.label;
        const idAlreadyShown =
          !model.id ||
          primaryName.toLowerCase().includes(model.id.toLowerCase()) ||
          model.label.toLowerCase().includes(model.id.toLowerCase());
        const metaParts: string[] = [];
        if (!idAlreadyShown) metaParts.push(model.id);
        if (providerTag) metaParts.push(providerTag);
        if (
          t2 &&
          (!providerTag ||
            providerTag.toLowerCase() !== String(t2).toLowerCase())
        ) {
          metaParts.push(String(t2));
        }
        const metaSuffix = metaParts.join(' · ');

        const title = (
          <Text>
            <Text color={theme.text.primary}>{primaryName}</Text>
            {isRuntime && <Text color={theme.status.warning}> · Runtime</Text>}
            {isQwenOAuth && !isRuntime && (
              <Text color={theme.status.warning}> · {t('Discontinued')}</Text>
            )}
          </Text>
        );
        const trailing = metaSuffix ? (
          <Text color={theme.ui.comment}>{metaSuffix}</Text>
        ) : undefined;

        // Include runtime / discontinued indicator in description
        let description =
          t2 === AuthType.QWEN_SUBSCRIPTION ? '' : model.description || '';
        if (isRuntime) {
          description = description
            ? `${description} (Runtime)`
            : 'Runtime model';
        }
        if (isQwenOAuth && !isRuntime) {
          description = t('Discontinued — switch to Coding Plan or API Key');
        }

        return {
          value,
          title,
          trailing,
          description,
          key: value,
        };
      },
    );
    return isAdvisorModelMode && matches('', t('Off'), '')
      ? [
          {
            value: ADVISOR_OFF_OPTION,
            title: <Text bold>{t('Off')}</Text>,
            description: t('Disable Advisor'),
            key: ADVISOR_OFF_OPTION,
          },
          ...options,
        ]
      : options;
  }, [availableModelEntries, isAdvisorModelMode, matches]);
  const modelOptionRowHeight = MODEL_OPTIONS.some(
    ({ description }) =>
      typeof description !== 'string' || description.trim().length > 0,
  )
    ? MODEL_OPTION_ROW_HEIGHT_WITH_DESCRIPTION
    : MODEL_OPTION_ROW_HEIGHT;
  // The error box adds its own marginTop plus one row per line (errorPrefix +
  // blank line from the "\n\n" join + the underlying error's own lines), plus
  // a buffer since the error Text wraps and long lines can span extra rows on
  // narrow terminals.
  const errorMessageRows = errorMessage
    ? 2 + errorMessage.split('\n').length
    : 0;
  const compactDialog =
    availableTerminalHeight !== undefined &&
    availableTerminalHeight <
      MODEL_DIALOG_FIXED_ROWS + 2 * modelOptionRowHeight + errorMessageRows;
  // Short views omit two padding rows, the compact metadata panel (3 rows),
  // and the blank gaps below the search row and above the footer (2 rows).
  const fixedRows = MODEL_DIALOG_FIXED_ROWS - (compactDialog ? 7 : 0);
  const maxModelItemsToShow =
    availableTerminalHeight === undefined
      ? MAX_MODEL_ITEMS_TO_SHOW
      : Math.max(
          1,
          Math.min(
            MAX_MODEL_ITEMS_TO_SHOW,
            Math.floor(
              (availableTerminalHeight - fixedRows - errorMessageRows) /
                modelOptionRowHeight,
            ),
          ),
        );

  // In fast model mode, default to the currently configured fast model
  const fastModelSetting = settings?.merged?.fastModel as string | undefined;
  const advisorModelSetting =
    typeof config?.getAdvisorModel === 'function'
      ? config.getAdvisorModel()
      : undefined;
  const voiceModelSetting = settings?.merged?.voiceModel as string | undefined;
  const visionModelSetting = settings?.merged?.visionModel as
    | string
    | undefined;
  const generationSetting = isVideoModelMode
    ? settings?.merged.videoModel
    : (settings?.merged?.imageModel as string | undefined);
  const parsedVisionModelValue = parseVisionModelSetting(visionModelSetting);
  const parsedGenerationValue = parseVisionModelSetting(generationSetting);
  const parsedFastModelSetting = useMemo(() => {
    if (!isFastModelMode) return undefined;
    try {
      return resolveModelId(fastModelSetting);
    } catch {
      return undefined;
    }
  }, [fastModelSetting, isFastModelMode]);
  const parsedAdvisorModelSetting = useMemo(() => {
    if (!isAdvisorModelMode || !config || !advisorModelSetting)
      return undefined;
    try {
      return resolveModelId(
        advisorModelSetting.split('\0')[0],
        buildModelIdContext(config),
      );
    } catch {
      return undefined;
    }
  }, [advisorModelSetting, config, isAdvisorModelMode]);
  const parsedVisionModelSetting = useMemo(() => {
    if (!isVisionModelMode) return undefined;
    try {
      return resolveModelId(parsedVisionModelValue?.selector);
    } catch {
      return undefined;
    }
  }, [parsedVisionModelValue?.selector, isVisionModelMode]);
  const parsedGenerationSetting = useMemo(() => {
    if (!isGenerationMode) return undefined;
    try {
      return resolveModelId(parsedGenerationValue?.selector);
    } catch {
      return undefined;
    }
  }, [parsedGenerationValue?.selector, isGenerationMode]);
  const preferredModelId =
    isFastModelMode && parsedFastModelSetting
      ? parsedFastModelSetting.modelId
      : isAdvisorModelMode && parsedAdvisorModelSetting
        ? parsedAdvisorModelSetting.modelId
        : isVisionModelMode && parsedVisionModelSetting
          ? parsedVisionModelSetting.modelId
          : isGenerationMode && parsedGenerationSetting
            ? parsedGenerationSetting.modelId
            : config?.getModel() || MAINLINE_CODER_MODEL;
  const isAuxiliaryModelMode =
    isFastModelMode ||
    isAdvisorModelMode ||
    isVoiceModelMode ||
    isVisionModelMode ||
    isCompactionModelMode ||
    isGenerationMode;
  // Check if current model is a runtime model
  // Runtime snapshot ID is already in $runtime|${authType}|${modelId} format
  const activeRuntimeSnapshot = isAuxiliaryModelMode
    ? undefined
    : config?.getActiveRuntimeModelSnapshot?.();
  const currentBaseUrl = config
    ?.getModelsConfig()
    .getGenerationConfig()?.baseUrl;
  // When `/model --fast <bare-id>` validated the model across all providers,
  // the setting persists as a bare model ID (no authType prefix) so that
  // runtime cross-auth lookups still work. Highlight the row that owns it
  // regardless of which provider that turns out to be — otherwise the
  // dialog would default to the current auth's first row and Enter would
  // silently overwrite the user's fast-model setting.
  // The picker can persist `authType:id\0<baseUrl>` (#12760); honour that
  // endpoint when re-highlighting, otherwise reopening the dialog and pressing
  // Enter re-pins the first same-id provider. Read it off the raw setting —
  // `resolveModelId` strips the suffix by design. When no row carries the
  // pinned endpoint (a project declaring its own `modelProviders` replaces the
  // user's), keep the same-id highlight documented above rather than falling
  // through to the current auth's first row, which Enter would overwrite.
  const findPreferredAuxEntry = (
    setting: { authType?: AuthType; modelId: string } | undefined,
    persisted: string | undefined,
  ) => {
    if (!setting) return undefined;
    const ownsId = ({
      authType: entryAuthType,
      model,
    }: (typeof availableModelEntries)[number]) =>
      (!setting.authType || entryAuthType === setting.authType) &&
      model.id === setting.modelId;
    // Trim before slicing: Config.pinnedAuxEndpoint and the sibling parse
    // paths trim first, so a whitespace-padded setting must highlight the
    // same row the runtime routes to.
    const endpoint = persisted?.trim().split('\0')[1];
    return (
      (endpoint
        ? availableModelEntries.find(
            (entry) => ownsId(entry) && entry.model.baseUrl === endpoint,
          )
        : undefined) ?? availableModelEntries.find(ownsId)
    );
  };
  const preferredFastModelEntry = isFastModelMode
    ? findPreferredAuxEntry(parsedFastModelSetting, fastModelSetting)
    : undefined;
  const advisorEndpointIndex = advisorModelSetting?.indexOf('\0') ?? -1;
  const advisorRegistryBaseUrl =
    advisorEndpointIndex < 0
      ? undefined
      : advisorModelSetting!.slice(advisorEndpointIndex + 1) || null;
  const preferredAdvisorModelEntry =
    isAdvisorModelMode && parsedAdvisorModelSetting
      ? availableModelEntries.find(
          ({ authType: t2, model, isRuntime }) =>
            (!parsedAdvisorModelSetting.authType ||
              t2 === parsedAdvisorModelSetting.authType) &&
            model.id === parsedAdvisorModelSetting.modelId &&
            (advisorRegistryBaseUrl === undefined ||
              (!isRuntime &&
                (model.registryBaseUrl ?? null) === advisorRegistryBaseUrl)),
        )
      : undefined;
  const matchingVoiceModelEntries =
    isVoiceModelMode && voiceModelSetting
      ? availableModelEntries.filter(
          ({ model }) =>
            findVoiceModels([model], voiceModelSetting).length === 1,
        )
      : [];
  const preferredVoiceModelEntry =
    matchingVoiceModelEntries.length === 1
      ? matchingVoiceModelEntries[0]
      : undefined;
  // Like fast mode, the vision/image settings may persist as a bare id
  // (cross-provider) or an `authType:modelId\0baseUrl` selector — highlight
  // whichever row owns it, keeping the same-id fallback when the pinned
  // endpoint matches no configured row (otherwise Enter silently re-pins an
  // unrelated row).
  const preferredVisionModelEntry = isVisionModelMode
    ? findPreferredAuxEntry(parsedVisionModelSetting, visionModelSetting)
    : undefined;
  const preferredGenerationEntry = isGenerationMode
    ? findPreferredAuxEntry(parsedGenerationSetting, generationSetting)
    : undefined;
  const parsedCompactionSetting = useMemo(() => {
    if (!isCompactionModelMode) return undefined;
    const raw = settings?.merged?.compactionModel?.trim();
    if (!raw) return undefined;
    try {
      return resolveModelId(raw);
    } catch {
      return undefined;
    }
  }, [settings?.merged?.compactionModel, isCompactionModelMode]);
  const preferredCompactionModelEntry = isCompactionModelMode
    ? findPreferredAuxEntry(
        parsedCompactionSetting,
        settings?.merged?.compactionModel as string | undefined,
      )
    : undefined;
  const preferredKey = activeRuntimeSnapshot
    ? activeRuntimeSnapshot.id
    : isAdvisorModelMode && !advisorModelSetting
      ? ADVISOR_OFF_OPTION
      : preferredVoiceModelEntry
        ? buildModelSelectionKey(
            preferredVoiceModelEntry.authType,
            preferredVoiceModelEntry.model.id,
            preferredVoiceModelEntry.model.baseUrl,
          )
        : preferredVisionModelEntry
          ? buildModelSelectionKey(
              preferredVisionModelEntry.authType,
              preferredVisionModelEntry.model.id,
              preferredVisionModelEntry.model.baseUrl,
            )
          : preferredCompactionModelEntry
            ? buildModelSelectionKey(
                preferredCompactionModelEntry.authType,
                preferredCompactionModelEntry.model.id,
                preferredCompactionModelEntry.model.baseUrl,
              )
            : preferredGenerationEntry
              ? buildModelSelectionKey(
                  preferredGenerationEntry.authType,
                  preferredGenerationEntry.model.id,
                  preferredGenerationEntry.model.baseUrl,
                )
              : preferredAdvisorModelEntry
                ? buildModelSelectionKey(
                    preferredAdvisorModelEntry.authType,
                    preferredAdvisorModelEntry.model.id,
                    preferredAdvisorModelEntry.model.registryBaseUrl,
                  )
                : preferredFastModelEntry
                  ? buildModelSelectionKey(
                      preferredFastModelEntry.authType,
                      preferredFastModelEntry.model.id,
                      preferredFastModelEntry.model.baseUrl,
                    )
                  : authType
                    ? buildModelSelectionKey(
                        authType,
                        preferredModelId,
                        currentBaseUrl,
                      )
                    : '';

  // Escape can arrive twice in one stdin chunk before the parent unmounts
  // the dialog; latch so onClose fires only once.
  const closeLatchRef = useRef(false);
  const selectionInFlightRef = useRef(false);
  const selectionCommittedRef = useRef(false);
  const reportAuxiliaryModelSelection = useCallback(
    (feedbackItem: HistoryItemWithoutId & Record<string, unknown>) => {
      uiState?.historyManager.addItem(feedbackItem, Date.now());
      config?.getChatRecordingService?.()?.recordSlashCommand({
        phase: 'result',
        rawCommand: isAdvisorModelMode ? '/advisor' : '/model',
        outputHistoryItems: [feedbackItem],
      });
    },
    [config, isAdvisorModelMode, uiState],
  );
  const closeWithoutSelection = useCallback(() => {
    if (closeLatchRef.current || selectionInFlightRef.current) return;
    closeLatchRef.current = true;
    onClose();
  }, [onClose]);

  const hasModels = availableModelEntries.length > 0 || isAdvisorModelMode;
  useKeypress(
    (key) => {
      if (
        (key.name === 'escape' && (!hasModels || !exitSearch())) ||
        (key.name === 'left' && isAuxiliaryModelMode)
      ) {
        closeWithoutSelection();
      } else if (hasModels) {
        handleKey(key);
      }
    },
    { isActive: true },
  );

  const displayModelOptions = useMemo(() => {
    if (!preferredKey) return MODEL_OPTIONS;
    return MODEL_OPTIONS.map((option) =>
      option.value === preferredKey
        ? {
            ...option,
            title: (
              <Text color={theme.status.success} bold>
                {option.title}
              </Text>
            ),
          }
        : option,
    );
  }, [MODEL_OPTIONS, preferredKey]);

  const initialIndex = useMemo(() => {
    const highlightedIndex = MODEL_OPTIONS.findIndex(
      (option) => option.value === highlightedValue,
    );
    if (highlightedIndex !== -1) return highlightedIndex;
    const index = MODEL_OPTIONS.findIndex(
      (option) => option.value === preferredKey,
    );
    if (index !== -1) return index;
    return MODEL_OPTIONS[0]?.value === ADVISOR_OFF_OPTION &&
      advisorModelSetting &&
      MODEL_OPTIONS.length > 1
      ? 1
      : 0;
  }, [MODEL_OPTIONS, highlightedValue, preferredKey, advisorModelSetting]);

  const handleHighlight = useCallback((value: string) => {
    setHighlightedValue(value);
  }, []);

  const highlightedEntry = useMemo(() => {
    const key = MODEL_OPTIONS[initialIndex]?.value;
    if (!key) return undefined;
    return availableModelEntries.find(
      ({ authType: t2, model, isRuntime, snapshotId }) => {
        const v =
          isRuntime && snapshotId
            ? snapshotId
            : buildModelSelectionKey(
                t2,
                model.id,
                isAdvisorModelMode ? model.registryBaseUrl : model.baseUrl,
              );
        return v === key;
      },
    );
  }, [MODEL_OPTIONS, initialIndex, availableModelEntries, isAdvisorModelMode]);

  const handleSelect = useCallback(
    async (selected: string) => {
      if (selectionInFlightRef.current || selectionCommittedRef.current) return;
      setErrorMessage(null);
      const selectedEntry = availableModelEntries.find(
        ({ authType: t2, model, isRuntime, snapshotId }) => {
          const value =
            isRuntime && snapshotId
              ? snapshotId
              : buildModelSelectionKey(
                  t2,
                  model.id,
                  isAdvisorModelMode ? model.registryBaseUrl : model.baseUrl,
                );
          return value === selected;
        },
      );

      if (isAdvisorModelMode) {
        if (!config) {
          setErrorMessage(t('Configuration not available.'));
          return;
        }
        if (selected === ADVISOR_OFF_OPTION) {
          settings.setValue(SettingScope.User, 'advisorModel', '');
          selectionInFlightRef.current = true;
          try {
            await config.setAdvisorModel(undefined);
          } finally {
            selectionInFlightRef.current = false;
          }
          reportAuxiliaryModelSelection({
            type: 'success',
            text: t('Advisor disabled'),
          });
          onClose();
          return;
        }
        if (!selectedEntry) {
          setErrorMessage(t('Selected Advisor model is unavailable.'));
          return;
        }

        hydrateApiKeyEnvFromSettings(settings, selectedEntry.model.envKey);
        // encodeAuxModelSelector already keeps the row's baseUrl as the
        // endpoint disambiguator; strip it here because advisorModel appends
        // the registry baseUrl itself below.
        const advisorSelector = encodeAuxModelSelector(selected).split(
          '\0',
          1,
        )[0];
        const advisorModel = selectedEntry.isRuntime
          ? advisorSelector
          : `${advisorSelector}\0${selectedEntry.model.registryBaseUrl ?? ''}`;
        // Managed allowlist: a model the registry dropped (no registered
        // route left) is not selectable, even when the availability check
        // alone would let it through (issue #12805, R5-3).
        const dropped = findUnregisteredAllowlistDrop(config, advisorModel, {
          fastModel: config.getFastModel?.(),
        });
        if (dropped) {
          setErrorMessage(t('Selected Advisor model is unavailable.'));
          return;
        }
        if (!checkAdvisorModelAvailability(config, advisorModel).available) {
          setErrorMessage(t('Selected Advisor model is unavailable.'));
          return;
        }
        prepareSubscriptionModelPersistence(
          settings,
          config,
          advisorModel,
          SettingScope.User,
        );
        selectionInFlightRef.current = true;
        let applied: boolean | undefined;
        try {
          applied = await config.setAdvisorModel(advisorModel);
        } finally {
          selectionInFlightRef.current = false;
        }
        if (applied === false) {
          setErrorMessage(t('Advisor configuration is unavailable.'));
          return;
        }
        if (config)
          persistSubscriptionModel(
            settings,
            config,
            advisorModel,
            SettingScope.User,
          );
        settings.setValue(SettingScope.User, 'advisorModel', advisorModel);
        reportAuxiliaryModelSelection({
          type: 'success',
          text: t('Advisor set to {{model}}', { model: advisorSelector }),
        });
        onClose();
        return;
      }

      if (isVoiceModelMode) {
        if (!selectedEntry) {
          setErrorMessage(t('Selected voice model is unavailable.'));
          return;
        }

        const voiceModel = getVoiceModelSelector(selectedEntry.model);
        if (!isSelectableVoiceModel(selectedEntry.model)) {
          setErrorMessage(formatUnsupportedVoiceModelMessage(voiceModel));
          return;
        }

        const scope = resolvePersistScope(settings, persistScope);
        const persistedVoiceModel = shareableAuxSelector(voiceModel, scope);
        if (config)
          persistSubscriptionModel(
            settings,
            config,
            persistedVoiceModel,
            scope,
          );
        settings.setValue(scope, 'voiceModel', persistedVoiceModel);
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Voice Model')}: ${formatAuxModelSelectorForDisplay(persistedVoiceModel)}${scopeSuffix}${endpointNotSavedNote(voiceModel, persistedVoiceModel)}`,
        });
        onClose();
        return;
      }

      hydrateApiKeyEnvFromSettings(settings, selectedEntry?.model.envKey);

      // Fast model mode: save authType:modelId (plus the baseUrl endpoint
      // disambiguator when the row carries one) so duplicate model ids
      // across providers bind the selected provider's credentials.
      if (isFastModelMode) {
        const fastModel = encodeAuxModelSelector(selected);
        const scope = resolvePersistScope(settings, persistScope);
        // The shareable workspace file only ever receives a provably public
        // endpoint; this session's in-memory pin keeps the picked row.
        const persistedFastModel = shareableAuxSelector(fastModel, scope);
        if (config)
          persistSubscriptionModel(settings, config, persistedFastModel, scope);
        settings.setValue(scope, 'fastModel', persistedFastModel);
        // Sync the runtime Config so forked agents pick up the change immediately.
        config?.setFastModel(fastModel);
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Fast Model')}: ${persistedFastModel.split('\0')[0]}${scopeSuffix}${endpointNotSavedNote(fastModel, persistedFastModel)}`,
        });
        onClose();
        return;
      }

      // Vision model mode: keep the selected row's baseUrl when present so
      // same-provider OpenAI-compatible endpoints with the same id stay distinct.
      if (isVisionModelMode) {
        const visionModel = encodeAuxModelSelector(selected);
        const visionModelDisplay =
          parseVisionModelSetting(visionModel)?.selector ?? visionModel;
        // Pinning the primary itself is ignored by the bridge at runtime, so
        // reject it here instead of persisting a dead pin and reporting success.
        if (
          selectedEntry &&
          config?.isCurrentPrimaryModel(selectedEntry.model)
        ) {
          setErrorMessage(
            t(
              "'{{model}}' is the current primary model and cannot be used as the vision bridge.",
              { model: visionModelDisplay },
            ),
          );
          return;
        }
        const scope = resolvePersistScope(settings, persistScope);
        if (config)
          persistSubscriptionModel(settings, config, visionModel, scope);
        settings.setValue(scope, 'visionModel', visionModel);
        // Sync runtime Config so the vision bridge picks it up without a restart.
        config?.setVisionModel(visionModel);
        // Honor the pin even if the model isn't image-capable, but warn — the
        // bridge will send images to it.
        const visionWarning =
          selectedEntry && !isImageCapable(selectedEntry.model)
            ? `\n${t("⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.", { model: visionModelDisplay })}`
            : '';
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Vision Model')}: ${visionModelDisplay}${scopeSuffix}${visionWarning}`,
        });
        onClose();
        return;
      }

      // Compaction model mode: persist the selected model for chat compression.
      if (isCompactionModelMode) {
        if (!selectedEntry || !config) {
          setErrorMessage(t('Selected compaction model is unavailable.'));
          return;
        }
        const compactionModelId = encodeAuxModelSelector(selected);
        const scope = resolvePersistScope(settings, persistScope);
        const persistedCompactionModel = shareableAuxSelector(
          compactionModelId,
          scope,
        );
        if (config)
          persistSubscriptionModel(
            settings,
            config,
            persistedCompactionModel,
            scope,
          );
        settings.setValue(scope, 'compactionModel', persistedCompactionModel);
        // Sync runtime Config so the compression service picks it up immediately.
        config.setCompactionModel(compactionModelId);
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t('Compaction Model')}: ${persistedCompactionModel.split('\0')[0]}${scopeSuffix}${endpointNotSavedNote(compactionModelId, persistedCompactionModel)}`,
        });
        onClose();
        return;
      }

      if (isGenerationMode) {
        if (!selectedEntry || !config) {
          setErrorMessage(
            t(
              isVideoModelMode
                ? 'Selected video model is unavailable.'
                : 'Selected image model is unavailable.',
            ),
          );
          return;
        }
        const generationModel = encodeGenerationModelSelector(selected);
        const generationModelDisplay =
          parseVisionModelSetting(generationModel)?.selector ?? generationModel;
        if (
          !(isVideoModelMode
            ? config.resolveVideoGenerationModel(generationModel)
            : config.resolveImageGenerationModel(generationModel))
        ) {
          setErrorMessage(
            t(
              "'{{model}}' must declare a valid HTTPS baseUrl and credential environment variable.",
              { model: generationModelDisplay },
            ),
          );
          return;
        }
        const scope = resolvePersistScope(settings, persistScope);
        selectionInFlightRef.current = true;
        try {
          await applyGenerationModel(
            settings,
            config,
            scope,
            isVideoModelMode ? 'videoModel' : 'imageModel',
            generationModel,
          );
        } finally {
          selectionInFlightRef.current = false;
        }
        const scopeSuffix =
          persistScope === 'workspace'
            ? t(' (this project)')
            : persistScope === 'user'
              ? t(' (global)')
              : '';
        reportAuxiliaryModelSelection({
          type: 'success',
          text: `${t(isVideoModelMode ? 'Video Model' : 'Image Model')}: ${generationModelDisplay}${scopeSuffix}`,
        });
        onClose();
        return;
      }

      // Block selection of discontinued qwen-oauth models
      // (only block non-runtime OAuth; runtime OAuth models from existing
      //  cached tokens are still allowed to work until the server rejects them)
      const isQwenOAuthSelection =
        selected.startsWith(`${AuthType.QWEN_OAUTH}::`) ||
        (selected.startsWith('$runtime|') &&
          selected.split('|')[1] === AuthType.QWEN_OAUTH);
      const isRuntimeOAuthSelection = selected.startsWith(
        `$runtime|${AuthType.QWEN_OAUTH}|`,
      );
      if (isQwenOAuthSelection && !isRuntimeOAuthSelection) {
        setErrorMessage(
          t(
            'Qwen OAuth free tier was discontinued on 2026-04-15. Please select a model from another provider or run /auth to switch.',
          ),
        );
        return;
      }

      let after: ContentGeneratorConfig | undefined;
      let effectiveAuthType: AuthType | undefined;
      let effectiveModelId = selected;
      let isRuntime = false;

      if (!config) {
        onClose();
        return;
      }

      try {
        // Determine if this is a runtime model selection
        // Runtime model format: $runtime|${authType}|${modelId}
        isRuntime = selected.startsWith('$runtime|');

        let selectedAuthType: AuthType;
        let modelId: string;

        let selectedBaseUrl: string | undefined;
        if (isRuntime) {
          // For runtime models, extract authType from the snapshot ID
          // Format: $runtime|${authType}|${modelId}
          const parts = selected.split('|');
          if (parts.length >= 2 && parts[0] === '$runtime') {
            selectedAuthType = parts[1] as AuthType;
          } else {
            selectedAuthType = authType as AuthType;
          }
          modelId = selected; // Pass the full snapshot ID to switchModel
        } else {
          const parsed = parseModelSelectionKey(selected);
          selectedAuthType = (parsed.authType || authType) as AuthType;
          modelId = parsed.modelId;
          selectedBaseUrl = parsed.baseUrl;
        }

        prepareSubscriptionModelPersistence(
          settings,
          config,
          `${selectedAuthType}:${modelId}${selectedBaseUrl ? `\0${selectedBaseUrl}` : ''}`,
          resolvePersistScope(settings, persistScope),
        );
        selectionInFlightRef.current = true;
        try {
          await switchPrimaryModel(
            config,
            settings,
            selectedAuthType,
            modelId,
            {
              ...(selectedAuthType !== authType &&
              selectedAuthType === AuthType.QWEN_OAUTH
                ? { requireCachedCredentials: true }
                : {}),
              baseUrl: selectedBaseUrl,
            },
          );
          selectionCommittedRef.current = true;
        } finally {
          selectionInFlightRef.current = false;
        }

        if (!isRuntime) {
          const event = new ModelSlashCommandEvent(modelId);
          logModelSlashCommand(config, event);
        }

        after = config.getContentGeneratorConfig?.() as
          | ContentGeneratorConfig
          | undefined;
        effectiveAuthType = after?.authType ?? selectedAuthType ?? authType;
        effectiveModelId = after?.model ?? modelId;
      } catch (e) {
        if (e instanceof SubscriptionOAuthError) {
          setErrorMessage(t(subscriptionErrorMessage(e)));
          return;
        }
        const baseErrorMessage = e instanceof Error ? e.message : String(e);
        // Use parsed modelId for display to avoid showing raw selection key
        // (which contains invisible \0 separator between modelId and baseUrl)
        const displayModelId = isRuntime
          ? effectiveModelId
          : parseModelSelectionKey(selected).modelId;
        const errorPrefix = isRuntime
          ? 'Failed to switch to runtime model.'
          : `Failed to switch model to '${displayModelId}'.`;
        setErrorMessage(`${errorPrefix}\n\n${baseErrorMessage}`);
        return;
      }

      try {
        const providerMatch =
          selectedEntry?.model.label.match(/^\[([^\]]+)\]\s+/);
        handleModelSwitchSuccess({
          config,
          settings,
          uiState,
          after,
          effectiveAuthType,
          effectiveModelId,
          // Persist the selected provider's baseUrl so the right provider is
          // restored next launch when several share the same id. Pair it with the
          // same resolved config that effectiveModelId comes from (`after`) so the
          // persisted (model.name, model.baseUrl) stays consistent even if
          // switchModel transforms the id; fall back to the picker entry's
          // baseUrl. Runtime models are keyed by snapshot id, so no disambiguator.
          effectiveBaseUrl: isRuntime
            ? undefined
            : (after?.baseUrl ?? selectedEntry?.model.baseUrl),
          providerLabel: providerMatch?.[1]?.trim(),
          isRuntime,
          persistScope,
        });
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        setErrorMessage(
          `${t('Model switched, but the selection could not be saved.')}\n\n${errorMessage}`,
        );
        return;
      }
      closeLatchRef.current = true;
      onClose();
    },
    [
      authType,
      config,
      onClose,
      settings,
      uiState,
      setErrorMessage,
      isFastModelMode,
      isAdvisorModelMode,
      isVoiceModelMode,
      isVisionModelMode,
      isCompactionModelMode,
      isGenerationMode,
      isVideoModelMode,
      availableModelEntries,
      persistScope,
      reportAuxiliaryModelSelection,
    ],
  );

  const activeTheme = themeManager.getActiveTheme();
  const metaSurfaceBg =
    theme.background.surface ??
    (activeTheme.name === 'NoColor'
      ? undefined
      : activeTheme.type === 'light'
        ? '#EFEFF2'
        : '#242428');
  const totalModelCount = availableModelEntries.length;
  const countLabel = searching
    ? `${MODEL_OPTIONS.length} / ${totalModelCount} ${totalModelCount === 1 ? 'model' : 'models'}`
    : `${MODEL_OPTIONS.length} ${MODEL_OPTIONS.length === 1 ? 'model' : 'models'}`;

  return (
    <DialogFrame paddingY={compactDialog ? 0 : 1}>
      <Box flexDirection="row" justifyContent="space-between" width="100%">
        <Text bold>
          {(isVoiceModelMode
            ? t('Select Voice Model')
            : isVisionModelMode
              ? t('Select Vision Model')
              : isCompactionModelMode
                ? t('Select Compaction Model')
                : isVideoModelMode
                  ? t('Select Video Model')
                  : isImageModelMode
                    ? t('Select Image Model')
                    : isAdvisorModelMode
                      ? t('Select Advisor Model')
                      : isFastModelMode
                        ? t('Select Fast Model')
                        : t('Select Model')) +
            (persistScope === 'workspace'
              ? t(' (this project)')
              : persistScope === 'user'
                ? t(' (global)')
                : '')}
        </Text>
        {hasModels && <Text color={theme.ui.comment}>{countLabel}</Text>}
      </Box>

      {!hasModels ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={theme.status.warning}>
            {t(
              'No models available for the current authentication type ({{authType}}).',
              {
                authType: authType ? String(authType) : t('(none)'),
              },
            )}
          </Text>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t(
                'Please configure models in settings.modelProviders or use environment variables.',
              )}
            </Text>
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column">
          <Box marginBottom={compactDialog ? 0 : 1}>
            <MouseTarget onClick={enterSearch}>
              {({ hovered }) => (
                <Text
                  color={
                    searching
                      ? theme.text.primary
                      : hovered
                        ? theme.text.primary
                        : theme.ui.comment
                  }
                  backgroundColor={
                    hovered ? getInteractiveSurfaceBg() : undefined
                  }
                  wrap="truncate"
                >
                  {hint(MODEL_OPTIONS.length)}
                </Text>
              )}
            </MouseTarget>
          </Box>
          {/* Ink defers selection to an effect. Discard pending indices when the filter changes. */}
          <DescriptiveRadioButtonSelect
            key={searchQuery ?? ''}
            isFocused={true}
            items={displayModelOptions}
            onSelect={handleSelect}
            onHighlight={handleHighlight}
            initialIndex={initialIndex}
            showNumbers={!searching}
            ignoreKey={ignoreListKey}
            maxItemsToShow={maxModelItemsToShow}
            highlightStyle="palette"
          />
        </Box>
      )}

      {highlightedEntry && !compactDialog && (
        <Box
          marginTop={1}
          paddingX={1}
          flexDirection="column"
          backgroundColor={metaSurfaceBg}
        >
          {highlightedEntry.authType === AuthType.QWEN_OAUTH &&
            !highlightedEntry.isRuntime && (
              <Text color={theme.status.warning} wrap="truncate-end">
                ⚠ {t('Discontinued — switch to Coding Plan or API Key')}
              </Text>
            )}
          <Text color={theme.text.secondary} wrap="truncate-end">
            {isVideoModelMode
              ? `${t('Video API')} · ${highlightedEntry.model.videoProtocol ?? t('(not set)')}`
              : `${formatCompactContextWindow(highlightedEntry.model.contextWindowSize)} · ${formatModalities(highlightedEntry.model.modalities)}`}
          </Text>
          {highlightedEntry.authType !== AuthType.QWEN_OAUTH &&
            highlightedEntry.authType !== AuthType.QWEN_SUBSCRIPTION && (
              <Text color={theme.ui.comment} wrap="truncate-end">
                {`${highlightedEntry.model.baseUrl ?? t('(default)')} · ${highlightedEntry.model.envKey ?? t('(not set)')}`}
              </Text>
            )}
        </Box>
      )}

      {errorMessage && (
        <Box marginTop={1} flexDirection="column" paddingX={1}>
          <Text color={theme.status.error} wrap="wrap">
            × {errorMessage}
          </Text>
        </Box>
      )}

      <Box marginTop={compactDialog ? 0 : 1} flexDirection="column">
        <Text color={theme.ui.comment}>{footer}</Text>
      </Box>
    </DialogFrame>
  );
}
