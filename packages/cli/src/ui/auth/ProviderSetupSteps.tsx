/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import Link from 'ink-link';
import { DescriptiveRadioButtonSelect } from '../components/shared/DescriptiveRadioButtonSelect.js';
import { TextInput } from '../components/shared/TextInput.js';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';
import { discoverProviderModels } from '@qwen-code/qwen-code-core/providers/model-discovery.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type {
  ModelWireApi,
  ProviderConfig,
  BaseUrlOption,
  ModelSpec,
} from '@qwen-code/qwen-code-core';
import type { ProviderSetupFlow } from './useProviderSetupFlow.js';
import { normalizeModelIds } from './useAuth.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NAV_HINT_SELECT = () => (
  <Box marginTop={1}>
    <Text color={theme?.text?.secondary}>
      {t('Enter to select, ↑↓ to navigate, Esc to go back')}
    </Text>
  </Box>
);

const NAV_HINT_INPUT = () => (
  <Box marginTop={1}>
    <Text color={theme.text.secondary}>
      {t('Enter to submit, Esc to go back')}
    </Text>
  </Box>
);

function resolveDocumentationUrl(
  config: ProviderConfig,
  baseUrl: string,
): string | undefined {
  if (!config.documentationUrl) return undefined;
  return typeof config.documentationUrl === 'function'
    ? config.documentationUrl(baseUrl)
    : config.documentationUrl;
}

// ---------------------------------------------------------------------------
// Step: Select BaseURL from options
// ---------------------------------------------------------------------------

function BaseUrlSelectStep({
  config,
  flow,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const options = config.baseUrl as BaseUrlOption[];
  const items = options.map((opt) => ({
    key: opt.id,
    title: t(opt.label),
    label: t(opt.label),
    description: <Text color={theme.text.secondary}>{opt.url}</Text>,
    value: opt.url,
  }));

  return (
    <>
      <Box marginTop={1}>
        <DescriptiveRadioButtonSelect
          items={items}
          initialIndex={flow.state.baseUrlOptionIndex}
          onSelect={flow.selectBaseUrl}
          onHighlight={flow.highlightBaseUrl}
          itemGap={1}
        />
      </Box>
      <NAV_HINT_SELECT />
    </>
  );
}

// ---------------------------------------------------------------------------
// Step: Free-form BaseURL input (custom provider)
// ---------------------------------------------------------------------------

function BaseUrlInputStep({
  flow,
  documentationUrl,
}: {
  flow: ProviderSetupFlow;
  documentationUrl?: string;
}): React.JSX.Element {
  return (
    <Box marginTop={1} flexDirection="column">
      <Box marginTop={1}>
        <Text color={theme.text.primary}>
          {t('Enter the API endpoint for this protocol.')}
        </Text>
      </Box>
      <Box marginTop={1}>
        <TextInput
          key="base-url-input"
          value={flow.state.baseUrl}
          onChange={flow.changeBaseUrl}
          onSubmit={flow.submitBaseUrl}
          placeholder={
            flow.state.baseUrlPlaceholder || 'https://api.openai.com/v1'
          }
        />
      </Box>
      {flow.state.baseUrlError && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{flow.state.baseUrlError}</Text>
        </Box>
      )}
      {documentationUrl && (
        <Box marginTop={1}>
          <Link url={documentationUrl} fallback={false}>
            <Text color={theme.text.link}>{t('Documentation')}</Text>
          </Link>
        </Box>
      )}
      <NAV_HINT_INPUT />
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Step: API Key input
// ---------------------------------------------------------------------------

function ApiKeyStep({
  config,
  flow,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const docUrl = resolveDocumentationUrl(config, flow.state.baseUrl);

  return (
    <Box marginTop={1} flexDirection="column">
      {docUrl && (
        <Box marginTop={1}>
          <Link url={docUrl} fallback={false}>
            <Text color={theme.text.link}>
              {t('Documentation')}: {docUrl}
            </Text>
          </Link>
        </Box>
      )}
      <Box marginTop={1}>
        <TextInput
          key="api-key-input"
          value={flow.state.apiKey}
          onChange={flow.changeApiKey}
          onSubmit={() => flow.submitApiKey(flow.state.apiKey)}
          placeholder={config.apiKeyPlaceholder ?? 'sk-...'}
        />
      </Box>
      {flow.state.apiKeyError && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{flow.state.apiKeyError}</Text>
        </Box>
      )}
      <NAV_HINT_INPUT />
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Step: Model IDs input
// ---------------------------------------------------------------------------

const MODEL_DESCRIPTION_COLUMN = 28;
const MODALITY_DISPLAY_ORDER = ['image', 'video', 'audio', 'pdf'] as const;
export const MODEL_CUSTOM_INPUT_FOCUS_INDEX = -2;
export const MODEL_SEARCH_INPUT_FOCUS_INDEX = -1;
export const MAX_MODELS_TO_SHOW = 8;

export interface ModelOption {
  key: string;
  value: string;
  label: string;
}

type ModelRecommendationSource = 'provider' | 'fallback';

export function formatModelOptionLabel(model: ModelSpec): string {
  const details: string[] = [];
  if (model.contextWindowSize) {
    details.push(`${model.contextWindowSize.toLocaleString('en-US')} tokens`);
  }
  if (model.enableThinking) {
    details.push('thinking');
  }
  const modalities = MODALITY_DISPLAY_ORDER.filter(
    (name) => model.modalities?.[name],
  );
  details.push(['text', ...modalities].join('/'));
  const suffix = details.length > 0 ? ` ${details.join(', ')}` : '';
  return `${model.id.padEnd(MODEL_DESCRIPTION_COLUMN)}${suffix}`;
}

export function modelOptionSearchText(item: ModelOption): string {
  return `${item.key} ${item.label} ${item.value}`.toLowerCase();
}

function uniqueModelIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

function mergeModelIds(
  customModelIdsText: string,
  selectedRecommendationKeys: string[],
): string[] {
  // Checked recommendations lead: models[0] becomes the active model on first setup.
  return uniqueModelIds([
    ...selectedRecommendationKeys,
    ...normalizeModelIds(customModelIdsText),
  ]);
}

function orderSelectedModelKeys(
  selectedKeys: Iterable<string>,
  modelOptions: ModelOption[],
  builtInModelIds: string[],
): string[] {
  const selected = new Set(selectedKeys);
  const builtIns = builtInModelIds.filter((id) => selected.has(id));
  const builtInSet = new Set(builtIns);
  return [
    ...builtIns,
    ...modelOptions
      .map((item) => item.key)
      .filter((id) => selected.has(id) && !builtInSet.has(id)),
  ];
}

function getRecommendedSelections(
  selectedModelIds: string[],
  modelOptions: ModelOption[],
  builtInModelIds: string[],
): string[] {
  const selectedSet = new Set(selectedModelIds);
  const servedIds = new Set(modelOptions.map((item) => item.key));
  return builtInModelIds.filter(
    (id) => selectedSet.has(id) && servedIds.has(id),
  );
}

function getCustomModelIdsText(
  selectedModelIds: string[],
  selectedRecommendationKeys: string[],
): string {
  const recommendedSelections = new Set(selectedRecommendationKeys);
  return selectedModelIds
    .filter((id) => !recommendedSelections.has(id))
    .join(', ');
}

function ModelIdsStep({
  config,
  flow,
  models = config.models ?? [],
  recommendationSource,
  syncChangesToFlow = true,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
  models?: ModelSpec[];
  recommendationSource?: ModelRecommendationSource;
  syncChangesToFlow?: boolean;
}): React.JSX.Element {
  const defaultIds = config.models?.map((m) => m.id).join(', ') ?? '';
  const hasSelectableModels = models.length > 0;
  const selectedModelIds = useMemo(
    () => normalizeModelIds(flow.state.modelIds),
    [flow.state.modelIds],
  );
  const modelOptions = useMemo<ModelOption[]>(
    () =>
      models.map((model) => ({
        key: model.id,
        value: model.id,
        label: formatModelOptionLabel(model),
      })),
    [models],
  );
  const builtInModelIds = useMemo(
    () => config.models?.map((model) => model.id) ?? [],
    [config.models],
  );
  const [focusedModelIndex, setFocusedModelIndex] = useState(
    MODEL_CUSTOM_INPUT_FOCUS_INDEX,
  );
  const [selectedRecommendationKeys, setSelectedRecommendationKeys] = useState(
    () =>
      getRecommendedSelections(
        selectedModelIds,
        modelOptions,
        config.uiGroup === 'custom' && recommendationSource === 'provider'
          ? modelOptions.map((model) => model.key)
          : builtInModelIds,
      ),
  );
  const [customModelIdsText, setCustomModelIdsText] = useState(() =>
    getCustomModelIdsText(
      recommendationSource === 'provider'
        ? selectedModelIds.filter(
            (id) =>
              !builtInModelIds.includes(id) ||
              flow.state.explicitModelIds.includes(id),
          )
        : selectedModelIds,
      selectedRecommendationKeys,
    ),
  );
  const [modelSearchQuery, setModelSearchQuery] = useState('');
  const filteredModelOptions = useMemo(() => {
    const normalizedQuery = modelSearchQuery.trim().toLowerCase();
    if (!normalizedQuery) {
      return modelOptions;
    }
    return modelOptions.filter((item) =>
      modelOptionSearchText(item).includes(normalizedQuery),
    );
  }, [modelOptions, modelSearchQuery]);
  const recommendedScrollOffset =
    focusedModelIndex < 0
      ? 0
      : Math.max(
          0,
          Math.min(
            focusedModelIndex - MAX_MODELS_TO_SHOW + 1,
            filteredModelOptions.length - MAX_MODELS_TO_SHOW,
          ),
        );
  const visibleModelOptions = filteredModelOptions.slice(
    recommendedScrollOffset,
    recommendedScrollOffset + MAX_MODELS_TO_SHOW,
  );

  const syncModelIds = useCallback(
    (customText: string, recommendationKeys: string[]) => {
      if (syncChangesToFlow) {
        flow.changeModelIds(
          mergeModelIds(customText, recommendationKeys).join(', '),
        );
      } else {
        // Edits commit only on Enter here, but a stale submit error must
        // still clear on edit, as changeModelIds does on the synced path.
        flow.clearModelIdsError();
      }
    },
    [flow, syncChangesToFlow],
  );

  const handleSubmitModelIds = useCallback(() => {
    flow.submitModelIds({
      modelIds: mergeModelIds(customModelIdsText, selectedRecommendationKeys),
    });
  }, [customModelIdsText, flow, selectedRecommendationKeys]);

  const handleCustomModelIdsChange = useCallback(
    (value: string) => {
      setCustomModelIdsText(value);
      syncModelIds(value, selectedRecommendationKeys);
    },
    [selectedRecommendationKeys, syncModelIds],
  );

  const toggleRecommendationAtIndex = useCallback(
    (index: number) => {
      const item = filteredModelOptions[index];
      if (!item) {
        return;
      }

      const nextSet = new Set(selectedRecommendationKeys);
      if (nextSet.has(item.key)) {
        nextSet.delete(item.key);
      } else {
        nextSet.add(item.key);
      }
      const nextKeys = orderSelectedModelKeys(
        nextSet,
        modelOptions,
        builtInModelIds,
      );
      setSelectedRecommendationKeys(nextKeys);
      syncModelIds(customModelIdsText, nextKeys);
    },
    [
      customModelIdsText,
      filteredModelOptions,
      builtInModelIds,
      modelOptions,
      selectedRecommendationKeys,
      syncModelIds,
    ],
  );

  useKeypress(
    (key) => {
      if (focusedModelIndex < 0) {
        return;
      }

      if (key.name === 'tab') {
        setFocusedModelIndex(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
        return;
      }

      if (key.name === 'up') {
        setFocusedModelIndex((index) =>
          index <= 0 ? MODEL_SEARCH_INPUT_FOCUS_INDEX : index - 1,
        );
        return;
      }

      if (key.name === 'down') {
        setFocusedModelIndex((index) =>
          Math.max(0, Math.min(index + 1, filteredModelOptions.length - 1)),
        );
        return;
      }

      if (key.name === 'space' || key.sequence === ' ') {
        toggleRecommendationAtIndex(focusedModelIndex);
        return;
      }

      if (key.name === 'return') {
        handleSubmitModelIds();
        return;
      }
    },
    { isActive: hasSelectableModels && focusedModelIndex >= 0 },
  );

  if (hasSelectableModels) {
    return (
      <Box marginTop={1} flexDirection="column">
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t(
              'Enter model IDs directly. Use commas to configure multiple models.',
            )}
          </Text>
        </Box>
        <Box marginTop={1}>
          <TextInput
            key="model-ids-input"
            value={customModelIdsText}
            onChange={handleCustomModelIdsChange}
            onSubmit={handleSubmitModelIds}
            onDown={() => {
              setFocusedModelIndex(MODEL_SEARCH_INPUT_FOCUS_INDEX);
            }}
            onTab={() => {
              setFocusedModelIndex(MODEL_SEARCH_INPUT_FOCUS_INDEX);
            }}
            placeholder="model-id"
            height={3}
            isActive={focusedModelIndex === MODEL_CUSTOM_INPUT_FOCUS_INDEX}
          />
        </Box>
        <Box marginTop={0}>
          <Text color={theme.text.secondary}>
            {t(
              recommendationSource === 'provider'
                ? 'Checked models are applied on submit but not copied into the input.'
                : 'Checked recommended models are applied on submit but not copied into the input.',
            )}
          </Text>
        </Box>
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {recommendationSource === 'provider'
              ? t('Models · from the provider · {{count}} checked', {
                  count: String(selectedRecommendationKeys.length),
                })
              : t('Recommended models')}
            {recommendationSource === 'fallback' &&
              t(' · provider list unavailable, showing built-ins')}
          </Text>
        </Box>
        <Box marginTop={0} flexDirection="column">
          <Text color={theme.text.secondary}>{t('Search')}</Text>
          <TextInput
            key="model-search-input"
            value={modelSearchQuery}
            onChange={setModelSearchQuery}
            onSubmit={handleSubmitModelIds}
            onUp={() => setFocusedModelIndex(MODEL_CUSTOM_INPUT_FOCUS_INDEX)}
            onDown={() => {
              if (filteredModelOptions.length > 0) {
                setFocusedModelIndex(0);
              }
            }}
            onTab={() => {
              if (filteredModelOptions.length > 0) {
                setFocusedModelIndex(0);
              }
            }}
            placeholder="search"
            isActive={focusedModelIndex === MODEL_SEARCH_INPUT_FOCUS_INDEX}
          />
        </Box>
        <Box marginTop={1} flexDirection="column">
          {visibleModelOptions.length > 0 ? (
            visibleModelOptions.map((item, visibleIndex) => {
              const modelIndex = recommendedScrollOffset + visibleIndex;
              const isFocused = focusedModelIndex === modelIndex;
              const isSelected = selectedRecommendationKeys.includes(item.key);
              const textColor = isFocused
                ? theme.status.success
                : isSelected
                  ? theme.text.accent
                  : theme.text.primary;
              return (
                <Box key={item.key} alignItems="flex-start">
                  <Box minWidth={4} flexShrink={0}>
                    <Text color={textColor}>
                      {isSelected ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY}
                    </Text>
                  </Box>
                  <Box flexGrow={1}>
                    <Text color={textColor}>{item.label}</Text>
                  </Box>
                </Box>
              );
            })
          ) : (
            <Text color={theme.text.secondary}>
              {t(
                recommendationSource === 'provider'
                  ? 'No models match.'
                  : 'No recommended models match.',
              )}
            </Text>
          )}
        </Box>
        {flow.state.modelIdsError && (
          <Box marginTop={1}>
            <Text color={theme.status.error}>{flow.state.modelIdsError}</Text>
          </Box>
        )}
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t(
              recommendationSource === 'provider'
                ? 'Enter to submit, ↑↓/Tab to switch input, search, and models, Space to toggle models, Esc to go back'
                : 'Enter to submit, ↑↓/Tab to switch input, search, and recommendations, Space to toggle recommendations, Esc to go back',
            )}
          </Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box marginTop={1} flexDirection="column">
      {recommendationSource === 'fallback' && config.uiGroup === 'custom' && (
        <Text color={theme.text.secondary}>
          {t('Could not list models. Enter model IDs manually.')}
        </Text>
      )}
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {defaultIds
            ? t('Enter model IDs separated by commas. Examples: {{modelIds}}', {
                modelIds: defaultIds,
              })
            : t('Enter model IDs separated by commas.')}
        </Text>
      </Box>
      <Box marginTop={1}>
        <TextInput
          key="model-ids-input"
          value={flow.state.modelIds}
          onChange={flow.changeModelIds}
          onSubmit={() => flow.submitModelIds()}
          placeholder={defaultIds || 'model-id-1, model-id-2'}
        />
      </Box>
      {flow.state.modelIdsError && (
        <Box marginTop={1}>
          <Text color={theme.status.error}>{flow.state.modelIdsError}</Text>
        </Box>
      )}
      <NAV_HINT_INPUT />
    </Box>
  );
}

function DiscoveringModelIdsStep({
  config,
  flow,
}: {
  config: ProviderConfig;
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<{
    models: ModelSpec[];
    source: ModelRecommendationSource;
  } | null>(null);
  const baseUrl = flow.state.baseUrl;
  const apiKey = flow.state.apiKey;
  const protocol =
    flow.state.protocol === AuthType.USE_ANTHROPIC
      ? 'anthropic'
      : flow.state.wireApi === 'responses'
        ? 'openai-responses'
        : 'openai';

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const builtInModels = config.models ?? [];

    void discoverProviderModels({
      baseUrl,
      apiKey,
      staticModels: builtInModels,
      signal: controller.signal,
      protocol,
      ...(config.uiGroup === 'custom' ? { maxRedirects: 0 } : {}),
    }).then((models) => {
      if (active) {
        setSnapshot({
          models: models ?? builtInModels,
          source: models ? 'provider' : 'fallback',
        });
      }
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [apiKey, baseUrl, config.models, config.uiGroup, protocol]);

  if (!snapshot) {
    return (
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('Loading models from provider…')}
        </Text>
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>{t('Esc to go back')}</Text>
        </Box>
      </Box>
    );
  }

  return (
    <ModelIdsStep
      config={config}
      flow={flow}
      models={snapshot.models}
      recommendationSource={snapshot.source}
      syncChangesToFlow={false}
    />
  );
}

// ---------------------------------------------------------------------------
// Step: Advanced config
// ---------------------------------------------------------------------------

function AdvancedConfigStep({
  flow,
}: {
  flow: ProviderSetupFlow;
}): React.JSX.Element {
  const {
    focusedConfigIndex,
    thinkingEnabled,
    modalityEnabled,
    modalityImage,
    modalityVideo,
    modalityAudio,
    modalityPdf,
    contextWindowSize,
  } = flow.state;
  const checkmark = (v: boolean) => (v ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY);
  const cursor = (index: number) => (focusedConfigIndex === index ? '›' : ' ');

  const ctxIdx = modalityEnabled ? 6 : 2;

  return (
    <Box marginTop={1} flexDirection="column">
      <Box marginTop={1}>
        <Text color={theme.text.primary}>
          {t('Optional: configure advanced generation settings.')}
        </Text>
      </Box>
      <Box marginTop={1} marginLeft={2}>
        <Text
          color={focusedConfigIndex === 0 ? theme.status.success : undefined}
        >
          {cursor(0)} {checkmark(thinkingEnabled)} {t('Enable thinking')}
        </Text>
      </Box>
      <Box marginTop={0} marginLeft={4}>
        <Text color={theme.text.secondary}>
          {t(
            'Allows the model to perform extended reasoning before responding.',
          )}
        </Text>
      </Box>
      <Box marginTop={1} marginLeft={2}>
        <Text
          color={focusedConfigIndex === 1 ? theme.status.success : undefined}
        >
          {cursor(1)} {checkmark(modalityEnabled)} {t('Enable modality')}
        </Text>
      </Box>
      <Box marginTop={0} marginLeft={4}>
        <Text color={theme.text.secondary}>
          {t('Enables multimodal input capabilities (image, video, etc.).')}
        </Text>
      </Box>
      {modalityEnabled && (
        <Box marginTop={0} marginLeft={6}>
          <Text
            color={focusedConfigIndex === 2 ? theme.status.success : undefined}
          >
            {cursor(2)} {checkmark(modalityImage)} {'Image  '}
          </Text>
          <Text
            color={focusedConfigIndex === 3 ? theme.status.success : undefined}
          >
            {cursor(3)} {checkmark(modalityVideo)} {'Video  '}
          </Text>
          <Text
            color={focusedConfigIndex === 4 ? theme.status.success : undefined}
          >
            {cursor(4)} {checkmark(modalityAudio)} {'Audio  '}
          </Text>
          <Text
            color={focusedConfigIndex === 5 ? theme.status.success : undefined}
          >
            {cursor(5)} {checkmark(modalityPdf)} {'PDF'}
          </Text>
        </Box>
      )}
      <Box marginTop={1} marginLeft={2}>
        <Text
          color={
            focusedConfigIndex === ctxIdx ? theme.status.success : undefined
          }
        >
          {cursor(ctxIdx)} {t('Context window')}:{' '}
        </Text>
        <TextInput
          value={contextWindowSize}
          onChange={flow.changeContextWindowSize}
          placeholder="auto"
          isActive={focusedConfigIndex === ctxIdx}
        />
      </Box>
      <Box marginTop={0} marginLeft={4}>
        <Text color={theme.text.secondary}>
          {t('Max input tokens (leave empty to auto-detect from model name).')}
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t(
            '↑↓ to navigate, Space to toggle, Enter to continue, Esc to go back',
          )}
        </Text>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Step: Review JSON
// ---------------------------------------------------------------------------

function ReviewStep({ flow }: { flow: ProviderSetupFlow }): React.JSX.Element {
  return (
    <Box marginTop={1} flexDirection="column">
      <Box marginTop={1}>
        <Text color={theme.text.primary}>
          {t('The following JSON will be saved to settings.json:')}
        </Text>
      </Box>
      <Box marginTop={1}>
        {flow.state.previewError ? (
          <Text color={theme.status.error}>{flow.state.previewError}</Text>
        ) : (
          <Text>{flow.state.previewJson}</Text>
        )}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Enter to save, Esc to go back')}
        </Text>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Protocol options
// ---------------------------------------------------------------------------

const PROTOCOL_ITEMS = [
  {
    key: AuthType.USE_OPENAI,
    title: t('OpenAI-compatible'),
    label: t('OpenAI-compatible'),
    description: t('Standard OpenAI API format (most common)'),
    value: AuthType.USE_OPENAI,
  },
  {
    key: AuthType.USE_ANTHROPIC,
    title: t('Anthropic-compatible'),
    label: t('Anthropic-compatible'),
    description: t('Anthropic Messages API format'),
    value: AuthType.USE_ANTHROPIC,
  },
  {
    key: AuthType.USE_GEMINI,
    title: t('Gemini-compatible'),
    label: t('Gemini-compatible'),
    description: t('Google Gemini API format'),
    value: AuthType.USE_GEMINI,
  },
];

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export interface ProviderSetupStepsProps {
  flow: ProviderSetupFlow;
}

export function ProviderSetupSteps({
  flow,
}: ProviderSetupStepsProps): React.JSX.Element | null {
  const { provider, step } = flow.state;

  // Keyboard handling for steps that need it (advancedConfig, review)
  useKeypress(
    (key) => {
      if (step === 'advancedConfig') {
        // The context-window row has an embedded TextInput that's conditionally
        // active. Restrict the focus-row navigation to unambiguous shortcuts —
        // arrow keys and the readline-style Ctrl+P/Ctrl+N — so typing a letter
        // into the context-window field never simultaneously moves the focus.
        const isFocusUp = key.name === 'up' || (key.ctrl && key.name === 'p');
        const isFocusDown =
          key.name === 'down' || (key.ctrl && key.name === 'n');
        if (isFocusUp) {
          flow.moveAdvancedFocusUp();
          return;
        }
        if (isFocusDown) {
          flow.moveAdvancedFocusDown();
          return;
        }
        if (key.name === 'space') {
          flow.toggleFocusedAdvancedOption();
          return;
        }
        if (key.name === 'return') {
          flow.submitAdvancedConfig();
          return;
        }
      }

      if (step === 'review' && key.name === 'return') {
        flow.submit();
      }
    },
    { isActive: step === 'advancedConfig' || step === 'review' },
  );

  if (!provider || !step) return null;

  switch (step) {
    case 'protocol': {
      const protocolOpts = provider.protocolOptions ?? [provider.protocol];
      const items = PROTOCOL_ITEMS.filter((p) =>
        protocolOpts.includes(p.value as AuthType),
      );
      return (
        <>
          <Box marginTop={1}>
            <DescriptiveRadioButtonSelect
              items={items}
              initialIndex={Math.max(
                0,
                items.findIndex((item) => item.value === flow.state.protocol),
              )}
              onSelect={flow.selectProtocol}
              itemGap={1}
            />
          </Box>
          <NAV_HINT_SELECT />
        </>
      );
    }

    case 'wireApi':
      return (
        <>
          <Box marginTop={1}>
            <DescriptiveRadioButtonSelect
              items={[
                {
                  key: 'chat-completions',
                  title: t('Chat Completions'),
                  description: t('Standard OpenAI API format (most common)'),
                  value: 'chat-completions' as ModelWireApi,
                },
                {
                  key: 'responses',
                  title: t('Responses'),
                  description: t(
                    'OpenAI Responses API — streaming reasoning + tool use',
                  ),
                  value: 'responses' as ModelWireApi,
                },
              ]}
              initialIndex={flow.state.wireApi === 'responses' ? 1 : 0}
              onSelect={flow.selectWireApi}
              itemGap={1}
            />
          </Box>
          <NAV_HINT_SELECT />
        </>
      );

    case 'baseUrl':
      if (Array.isArray(provider.baseUrl)) {
        return <BaseUrlSelectStep config={provider} flow={flow} />;
      }
      return (
        <BaseUrlInputStep
          flow={flow}
          documentationUrl={resolveDocumentationUrl(
            provider,
            flow.state.baseUrl,
          )}
        />
      );

    case 'apiKey':
      return <ApiKeyStep config={provider} flow={flow} />;

    case 'models':
      if (
        provider.supportsModelDiscovery ||
        (provider.uiGroup === 'custom' &&
          [AuthType.USE_OPENAI, AuthType.USE_ANTHROPIC].includes(
            flow.state.protocol,
          ))
      ) {
        return <DiscoveringModelIdsStep config={provider} flow={flow} />;
      }
      return <ModelIdsStep config={provider} flow={flow} />;

    case 'advancedConfig':
      return <AdvancedConfigStep flow={flow} />;

    case 'review':
      return <ReviewStep flow={flow} />;

    default:
      return null;
  }
}
