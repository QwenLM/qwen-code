/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Full /auth onboarding flow (#57, M4 fidelity pass): a native OpenTUI port
 * of ink's AuthDialog + ProviderSetupSteps. The navigation state machine
 * (main → alibaba/thirdparty-select → provider-setup), the setup-flow state
 * (useProviderSetupFlow — renderer-agnostic, reused verbatim from the ink
 * tree) and the final submit (buildInstallPlan → applyProviderInstallPlan,
 * the same write path useAuth.handleProviderSubmit drives) mirror the ink
 * implementation; only the view layer is OpenTUI.
 *
 * Known simplification vs ink (recorded in the gap tracker):
 *  - documentation/TOS links render as plain text (no OSC 8 in dialogs).
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Command, keyMatchers } from '../keyMatchers.js';
import {
  useKeyboard,
  usePaste,
  useRenderer,
  useTerminalDimensions,
} from '@opentui/react';
import type { PasteEvent } from '@opentui/core';
import { decodePasteBytes } from '@opentui/core';
import type {
  BaseUrlOption,
  Config,
  ProviderConfig,
  ProviderSetupInputs,
  ModelWireApi,
  ModelSpec,
} from '@qwen-code/qwen-code-core';
import {
  QWENCLOUD_PROVIDERS,
  ALIBABA_PROVIDERS,
  THIRD_PARTY_PROVIDERS,
  findProviderById,
} from '@qwen-code/qwen-code-core/providers/all-providers.js';
import { applyProviderInstallPlan } from '@qwen-code/qwen-code-core/providers/install.js';
import { discoverProviderModels } from '@qwen-code/qwen-code-core/providers/model-discovery.js';
import { customProvider } from '@qwen-code/qwen-code-core/providers/presets/custom-provider.js';
import {
  buildInstallPlan,
  getModelsForProviderProtocol,
  findExistingProviderModels,
} from '@qwen-code/qwen-code-core/providers/provider-config.js';
import { logAuth } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { AuthEvent } from '@qwen-code/qwen-code-core/telemetry/types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  createLoadedSettingsAdapter,
  getRawModelProviders,
} from '../../config/loadedSettingsAdapter.js';
import { t } from '../../i18n/index.js';
import { ICON, SPINNER_FRAMES, SPINNER_INTERVAL_MS } from '../constants.js';
import {
  useProviderSetupFlow,
  type ProviderSetupFlow,
  type SetupStep,
} from '../auth/useProviderSetupFlow.js';
import { normalizeModelIds } from '../auth/useAuth.js';
import {
  MAX_MODELS_TO_SHOW,
  MODEL_CUSTOM_INPUT_FOCUS_INDEX,
  MODEL_SEARCH_INPUT_FOCUS_INDEX,
  formatModelOptionLabel,
  modelOptionSearchText,
  type ModelOption,
} from '../auth/ProviderSetupSteps.js';
import { toOriginalKey } from './key-map.js';
import { isPrintableKeyInput } from './input-prompt-key.js';
import { normalizePastedText } from './input-prompt-model.js';
import {
  clipToWidth,
  sanitizeTerminalText,
  truncateToWidth,
} from '../utils/textUtils.js';
import { caretSpans, useLineEdit } from './line-edit.js';
import { Shell, shellBodyChromeRows } from './dialogs-misc.js';
import {
  findNextEnabledIndex,
  getSelectionScrollOffset,
  wrappedRows,
} from './dialogs-core.js';
import {
  DEFAULT_MAX_ITEMS_TO_SHOW,
  dialogContentWidth,
} from './dialogs-shared.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import { C } from './theme.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { useSubscription } from '../auth/use-subscription.js';
import type { HistoryItemInfo } from '../types.js';
import { subscriptionSuccessMessage } from '../auth/subscription-success.js';
import { activateSubscription } from '../auth/activate-subscription.js';
import { useBatchSafeCursor, useBatchSafeState } from './batch-cursor.js';

// ---------------------------------------------------------------------------
// Types & static data (AuthDialog parity)
// ---------------------------------------------------------------------------

type ViewLevel =
  | 'subscription'
  | 'main'
  | 'qwencloud-select'
  | 'alibaba-select'
  | 'thirdparty-select'
  | 'provider-setup';

type MainOption =
  | 'QWEN_SUBSCRIPTION'
  | 'QWENCLOUD'
  | 'ALIBABA_MODELSTUDIO'
  | 'THIRD_PARTY_PROVIDERS'
  | 'CUSTOM_PROVIDER';

interface RadioItem {
  key: string;
  isNew?: boolean;
  label: string;
  description?: string;
  disabled?: boolean;
  value: string;
}

const MAIN_ITEMS: RadioItem[] = [
  {
    key: 'QWENCLOUD',
    label: t('QwenCloud'),
    description: t(
      'Official recommended setup: Token Plan or Standard API Key',
    ),
    value: 'QWENCLOUD',
  },
  {
    key: 'ALIBABA_MODELSTUDIO',
    label: t('Alibaba ModelStudio'),
    description: t(
      'Official recommended setup: Coding Plan, Token Plan, or Standard API Key',
    ),
    value: 'ALIBABA_MODELSTUDIO',
  },
  {
    key: 'THIRD_PARTY_PROVIDERS',
    label: t('Third-party Providers'),
    description: t('Choose a built-in provider and connect with an API key'),
    value: 'THIRD_PARTY_PROVIDERS',
  },
  {
    key: 'CUSTOM_PROVIDER',
    label: t('Custom Provider'),
    description: t(
      'Manually connect a local server, proxy, or unsupported provider',
    ),
    value: 'CUSTOM_PROVIDER',
  },
];

const PROTOCOL_ITEMS: RadioItem[] = [
  {
    key: AuthType.USE_OPENAI,
    label: t('OpenAI-compatible'),
    description: t('Standard OpenAI API format (most common)'),
    value: AuthType.USE_OPENAI,
  },
  {
    key: AuthType.USE_ANTHROPIC,
    label: t('Anthropic-compatible'),
    description: t('Anthropic Messages API format'),
    value: AuthType.USE_ANTHROPIC,
  },
  {
    key: AuthType.USE_GEMINI,
    label: t('Gemini-compatible'),
    description: t('Google Gemini API format'),
    value: AuthType.USE_GEMINI,
  },
];

const VIEW_TITLES: Record<string, () => string> = {
  main: () => t('Connect a Provider'),
  'qwencloud-select': () => t('QwenCloud · Access Method'),
  'alibaba-select': () => t('Alibaba ModelStudio · Access Method'),
  'thirdparty-select': () => t('Third-party Providers · Provider'),
};

function providerToItem(config: ProviderConfig): RadioItem {
  return {
    key: config.id,
    label: t(config.label),
    description: t(config.description),
    value: config.id,
  };
}

function getStepLabel(step: string | null, p: ProviderConfig): string {
  if (step === 'protocol') return t('Protocol');
  if (step === 'wireApi') return t('API');
  if (step === 'baseUrl') {
    if (p.uiLabels?.baseUrlStepTitle) return t(p.uiLabels.baseUrlStepTitle);
    return Array.isArray(p.baseUrl) ? t('Endpoint') : t('Base URL');
  }
  if (step === 'apiKey') return t('API Key');
  if (step === 'models') return t('Model IDs');
  if (step === 'advancedConfig') return t('Advanced Config');
  if (step === 'review') return t('Review');
  return '';
}

function resolveDocumentationUrl(
  config: ProviderConfig,
  baseUrl: string,
): string | undefined {
  if (!config.documentationUrl) return undefined;
  return typeof config.documentationUrl === 'function'
    ? config.documentationUrl(baseUrl)
    : config.documentationUrl;
}

const NAV_HINT_SELECT = t('Enter to select, ↑↓ to navigate, Esc to go back');
const NAV_HINT_INPUT = t('Enter to submit, Esc to go back');

// The model-IDs step's runs, hoisted so the region budget measures the same
// strings the step paints.
const MODELS_INTRO = t(
  'Enter model IDs directly. Use commas to configure multiple models.',
);
const MODELS_CHECKED_NOTE = t(
  'Checked recommended models are applied on submit but not copied into the input.',
);
const MODELS_RECOMMENDED = t('Recommended models');
const MODELS_SEARCH = t('Search');
const MODELS_EMPTY = t('No recommended models match.');
const MODELS_HINT = t(
  'Enter to submit, ↑↓/Tab to switch input, search, and recommendations, Space to toggle recommendations, Esc to go back',
);

// ---------------------------------------------------------------------------
// Shared view primitives
// ---------------------------------------------------------------------------

/**
 * The item window a wizard radio list pays out of the region: an item paints
 * its label and, when it carries one, its description — one physical row
 * each, the runs clipped to the columns the row owns — with a margin row
 * between items, so a region row budget paints floor((budget + 1) / stride)
 * items. A zero-row window paints nothing, and the list's keys refuse the
 * rows nothing painted. ink's selection-list cap applies throughout.
 */
function wizardListWindow(
  regionHeight: number | undefined,
  chromeRows: number,
  itemCount: number,
  rowsPerItem: 1 | 2,
): number {
  if (regionHeight === undefined) {
    return Math.min(DEFAULT_MAX_ITEMS_TO_SHOW, itemCount);
  }
  const budget = regionHeight - chromeRows;
  const stride = rowsPerItem + 1;
  return Math.max(
    0,
    Math.min(
      DEFAULT_MAX_ITEMS_TO_SHOW,
      itemCount,
      Math.floor((budget + 1) / stride),
    ),
  );
}

function RadioList({
  items,
  cursor,
  offset = 0,
  maxItems,
  marginTop = 1,
}: {
  items: RadioItem[];
  cursor: number;
  /** First item the window paints; it follows the cursor. */
  offset?: number;
  /** The items the region budget pays for; undefined paints them all. */
  maxItems?: number;
  /**
   * The list's margin row, charged in the caller's chrome count; a region
   * too short for even one item sheds it (and drops the charge to match)
   * before it sheds the last item.
   */
  marginTop?: number;
}) {
  const { width } = useTerminalDimensions();
  const runWidth = Math.max(1, dialogContentWidth(width) - 2);
  const windowed =
    maxItems === undefined ? items : items.slice(offset, offset + maxItems);
  return (
    <box flexDirection="column" marginTop={marginTop}>
      {windowed.map((item, windowIndex) => {
        const selected = offset + windowIndex === cursor && !item.disabled;
        const showNew = item.isNew && runWidth > 4;
        return (
          <box
            key={item.key}
            id={
              selected
                ? 'screen-reader-selected-auth'
                : 'screen-reader-unselected-auth'
            }
            flexDirection="column"
            marginTop={windowIndex === 0 ? 0 : 1}
          >
            <box flexDirection="row" alignItems="flex-start">
              <box minWidth={2} flexShrink={0}>
                <text fg={item.disabled ? C.dim : selected ? C.green : C.text}>
                  {selected ? '›' : ' '}
                </text>
              </box>
              <box flexDirection="column" flexGrow={1}>
                <text fg={item.disabled ? C.dim : selected ? C.green : C.text}>
                  {truncateToWidth(
                    item.label,
                    showNew ? runWidth - 4 : runWidth,
                  )}
                  {showNew && <span fg={C.accent}> New</span>}
                </text>
                {item.description ? (
                  <text fg={C.dim}>
                    {truncateToWidth(item.description, runWidth)}
                  </text>
                ) : null}
              </box>
            </box>
          </box>
        );
      })}
    </box>
  );
}

/**
 * A dialog field's text with ink's software cursor: the cell under the caret
 * drawn on a background, and an empty field putting that cell on its
 * placeholder's first character so it still shows where text will start.
 */
function FieldText({
  value,
  caret,
  placeholder,
  active,
}: {
  value: string;
  caret: number;
  placeholder?: string;
  active?: boolean;
}) {
  if (value.length === 0 && placeholder) {
    if (!active)
      return (
        <text id={`screen-reader-caret-inactive-${caret}`} fg={C.dim}>
          {placeholder}
        </text>
      );
    return (
      <>
        <text
          id={`screen-reader-caret-active-${caret}`}
          fg={C.hover}
          bg={C.accent}
        >
          {placeholder.slice(0, 1)}
        </text>
        <text fg={C.dim}>{placeholder.slice(1)}</text>
      </>
    );
  }
  const spans = caretSpans({ text: value, cursor: caret });
  const before = sanitizeTerminalText(spans.before);
  const after = sanitizeTerminalText(spans.after);
  return (
    <>
      {before ? <text fg={C.text}>{before}</text> : null}
      {/* The character belongs to the value whatever owns the focus; only the
          highlight says which field the caret is in. Dropping it while inactive
          would print a value one character shorter than the one held. */}
      {active ? (
        <text
          id={`screen-reader-caret-active-${caret}`}
          fg={C.hover}
          bg={C.accent}
        >
          {sanitizeTerminalText(spans.at) || ' '}
        </text>
      ) : (
        <text id={`screen-reader-caret-inactive-${caret}`} fg={C.text}>
          {sanitizeTerminalText(spans.at)}
        </text>
      )}
      {after ? <text fg={C.text}>{after}</text> : null}
    </>
  );
}

function InputLine({
  value,
  caret,
  placeholder,
  active,
  marginTop = 1,
  secret = false,
}: {
  secret?: boolean;
  value: string;
  caret: number;
  placeholder?: string;
  active?: boolean;
  marginTop?: number;
}) {
  return (
    <box
      id={
        secret
          ? 'screen-reader-protected-input'
          : value.length === 0 && placeholder
            ? 'screen-reader-input-line-placeholder'
            : 'screen-reader-input-line'
      }
      flexDirection="row"
      marginTop={marginTop}
    >
      <text id="screen-reader-input-glyph" fg={C.accent}>
        {'> '}
      </text>
      <FieldText
        value={value}
        caret={caret}
        placeholder={placeholder}
        active={active}
      />
    </box>
  );
}

/**
 * Shared single-line text-input key handling (backend ask-user parity). Returns
 * the caret offset so the row can put its cursor cell where ink's would be. The
 * submit's own verdict is what settles the field, so a step that reports nothing
 * cannot leave the latch unarmed. `retrySeq` re-arms it: on the last step a
 * `true` only means the install was fired, and when that install fails the same
 * step stays mounted for the rest of the dialog's life.
 */
function useLineInputKeys(
  value: string,
  onChange: (next: string) => void,
  onSubmit: (text: string) => boolean,
  retrySeq: number,
): number {
  const line = useLineEdit(value, onChange, retrySeq);
  useKeyboard((key) => {
    if (line.settled) return;
    const o = toOriginalKey(key);
    if (o.name === 'return' || o.name === 'enter') {
      if (onSubmit(line.text)) line.settle();
      return;
    }
    if (keyMatchers[Command.CLEAR_INPUT](o)) {
      line.clear();
      return;
    }
    if (!line.handleKey(o) && isPrintableKeyInput(key)) {
      line.insert(key.sequence);
    }
  });
  // Bracketed pastes arrive as one PasteEvent with no keypress per character
  // (ink parity: its keypress state machine broadcasts the buffered paste as a
  // single `paste` key, which TextInput's buffer inserts verbatim). The main
  // composer's editor is unfocused while a dialog owns input, so consume the
  // paste here instead of letting it drop.
  usePaste((event: PasteEvent) => {
    const text = normalizePastedText(decodePasteBytes(event.bytes));
    if (!text) return;
    event.preventDefault();
    line.insert(text);
  });
  return line.caret;
}

// ---------------------------------------------------------------------------
// Setup steps (ProviderSetupSteps parity)
// ---------------------------------------------------------------------------

/** The region budget a radio-list step windows itself from, and the chrome
 * rows the step's view already spent (the Shell frame, the footer hint, and
 * an armed error). */
interface StepWindow {
  regionHeight: number | undefined;
  chromeRows: number;
  /** The shell and error rows alone, for a step that paints its own hint. */
  baseChromeRows: number;
}

type StepWindowProps = { flow: ProviderSetupFlow; window: StepWindow };

function ProtocolStep({ flow, window }: StepWindowProps) {
  const provider = flow.state.provider!;
  const items = useMemo(() => {
    const protocolOpts = provider.protocolOptions ?? [provider.protocol];
    return PROTOCOL_ITEMS.filter((p) =>
      protocolOpts.includes(p.value as AuthType),
    );
  }, [provider]);
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor(() =>
    Math.max(
      0,
      items.findIndex((item) => item.value === flow.state.protocol),
    ),
  );
  const maxItems = wizardListWindow(
    window.regionHeight,
    window.chromeRows,
    items.length,
    2,
  );
  const offset = getSelectionScrollOffset(cursor, items.length, maxItems);
  useKeyboard((key) => {
    if (maxItems < 1) return;
    const o = toOriginalKey(key);
    if (o.name === 'up' || o.name === 'down') {
      setCursor(findNextEnabledIndex(items, cursorRef.current, o.name));
    } else if (o.name === 'return') {
      const item = items[cursorRef.current];
      if (item) flow.selectProtocol(item.value as AuthType);
    }
  });
  return (
    <>
      <RadioList
        items={items}
        cursor={cursor}
        offset={offset}
        maxItems={maxItems}
      />
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_SELECT}</text>
      </box>
    </>
  );
}

function ApiStep({ flow, window }: StepWindowProps) {
  const items: RadioItem[] = [
    {
      key: 'chat-completions',
      label: t('Chat Completions'),
      value: 'chat-completions',
    },
    { key: 'responses', label: t('Responses'), value: 'responses' },
  ];
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor(
    flow.state.wireApi === 'responses' ? 1 : 0,
  );
  const maxItems = wizardListWindow(
    window.regionHeight,
    window.chromeRows,
    items.length,
    1,
  );
  const offset = getSelectionScrollOffset(cursor, items.length, maxItems);
  useKeyboard((key) => {
    if (maxItems < 1) return;
    const o = toOriginalKey(key);
    if (o.name === 'up') setCursor(0);
    else if (o.name === 'down') setCursor(1);
    else if (o.name === 'return')
      flow.selectWireApi(items[cursorRef.current]!.value as ModelWireApi);
  });
  return (
    <>
      <RadioList
        items={items}
        cursor={cursor}
        offset={offset}
        maxItems={maxItems}
      />
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_SELECT}</text>
      </box>
    </>
  );
}

function BaseUrlSelectStep({
  provider,
  flow,
  window,
}: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  window: StepWindow;
}) {
  const options = provider.baseUrl as BaseUrlOption[];
  const items: RadioItem[] = options.map((opt) => ({
    key: opt.id,
    label: t(opt.label),
    description: opt.url,
    value: opt.url,
  }));
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor(
    flow.state.baseUrlOptionIndex,
  );
  const maxItems = wizardListWindow(
    window.regionHeight,
    window.chromeRows,
    items.length,
    2,
  );
  const offset = getSelectionScrollOffset(cursor, items.length, maxItems);
  useKeyboard((key) => {
    if (maxItems < 1) return;
    const o = toOriginalKey(key);
    if (o.name === 'up' || o.name === 'down') {
      const next = findNextEnabledIndex(items, cursorRef.current, o.name);
      setCursor(next);
      // ink onHighlight parity: remember the highlighted option so a
      // go-back later restores the cursor.
      const item = items[next];
      if (item) flow.highlightBaseUrl(item.value);
    } else if (o.name === 'return') {
      const item = items[cursorRef.current];
      if (item) flow.selectBaseUrl(item.value);
    }
  });
  return (
    <>
      <RadioList
        items={items}
        cursor={cursor}
        offset={offset}
        maxItems={maxItems}
      />
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_SELECT}</text>
      </box>
    </>
  );
}

function BaseUrlInputStep({
  flow,
  documentationUrl,
  retrySeq,
}: {
  flow: ProviderSetupFlow;
  documentationUrl?: string;
  retrySeq: number;
}) {
  const caret = useLineInputKeys(
    flow.state.baseUrl,
    flow.changeBaseUrl,
    (text) => flow.submitBaseUrl(text),
    retrySeq,
  );
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={C.text}>{t('Enter the API endpoint for this protocol.')}</text>
      <InputLine
        value={flow.state.baseUrl}
        caret={caret}
        placeholder={
          flow.state.baseUrlPlaceholder || 'https://api.openai.com/v1'
        }
        active
      />
      {flow.state.baseUrlError && (
        <box marginTop={1}>
          <text fg={C.red}>{flow.state.baseUrlError}</text>
        </box>
      )}
      {documentationUrl && (
        <box marginTop={1}>
          <text
            fg={C.purple}
          >{`${t('Documentation')}: ${documentationUrl}`}</text>
        </box>
      )}
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_INPUT}</text>
      </box>
    </box>
  );
}

function ApiKeyStep({
  provider,
  flow,
  retrySeq,
}: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  retrySeq: number;
}) {
  const docUrl = resolveDocumentationUrl(provider, flow.state.baseUrl);
  const caret = useLineInputKeys(
    flow.state.apiKey,
    flow.changeApiKey,
    (text) => flow.submitApiKey(text),
    retrySeq,
  );
  return (
    <box flexDirection="column" marginTop={1}>
      {docUrl && (
        <box marginTop={1}>
          <text fg={C.purple}>{`${t('Documentation')}: ${docUrl}`}</text>
        </box>
      )}
      <InputLine
        secret
        value={flow.state.apiKey}
        caret={caret}
        placeholder={provider.apiKeyPlaceholder ?? 'sk-...'}
        active
      />
      {flow.state.apiKeyError && (
        <box marginTop={1}>
          <text fg={C.red}>{flow.state.apiKeyError}</text>
        </box>
      )}
      <box marginTop={1}>
        <text fg={C.dim}>{NAV_HINT_INPUT}</text>
      </box>
    </box>
  );
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids)];
}

function DiscoveringModelsStep(props: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  retrySeq: number;
  window: StepWindow;
}) {
  const { provider, flow } = props;
  const [snapshot, setSnapshot] = useState<{
    models: ModelSpec[];
    source: 'provider' | 'fallback';
  } | null>(null);
  const { baseUrl, apiKey, protocol, wireApi } = flow.state;
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const models = provider.models ?? [];
    void discoverProviderModels({
      baseUrl,
      apiKey,
      staticModels: models,
      protocol:
        protocol === AuthType.USE_ANTHROPIC
          ? 'anthropic'
          : wireApi === 'responses'
            ? 'openai-responses'
            : 'openai',
      ...(provider.uiGroup === 'custom' ? { maxRedirects: 0 } : {}),
      signal: controller.signal,
    }).then((discovered) => {
      if (active) {
        setSnapshot({
          models: discovered ?? models,
          source: discovered ? 'provider' : 'fallback',
        });
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [apiKey, baseUrl, protocol, wireApi, provider.models, provider.uiGroup]);
  useKeyboard(() => {});
  if (!snapshot) {
    return (
      <box flexDirection="column" marginTop={1}>
        <text fg={C.dim}>{t('Loading models from provider…')}</text>
        <box marginTop={1}>
          <text fg={C.dim}>{t('Esc to go back')}</text>
        </box>
      </box>
    );
  }
  return (
    <ModelsStep
      {...props}
      models={snapshot.models}
      recommendationSource={snapshot.source}
      syncChangesToFlow={false}
    />
  );
}

/**
 * Model IDs step. Custom IDs and the recommended multi-select both feed the
 * shared flow.state.modelIds, exactly like the ink ModelIdsStep this mirrors.
 */
function ModelsStep({
  provider,
  flow,
  retrySeq,
  window,
  models = provider.models ?? [],
  recommendationSource,
  syncChangesToFlow = true,
}: {
  provider: ProviderConfig;
  flow: ProviderSetupFlow;
  retrySeq: number;
  window: StepWindow;
  models?: ModelSpec[];
  recommendationSource?: 'provider' | 'fallback';
  syncChangesToFlow?: boolean;
}) {
  // ink ModelIdsStep parity: rows carry the formatted label (id padded to the
  // description column plus context/thinking/modality details), the list is a
  // search-filtered window of MAX_MODELS_TO_SHOW rows, and focus is conveyed by
  // colour alone — ink draws no cursor glyph here.
  const modelOptions = useMemo<ModelOption[]>(
    () =>
      models.map((model) => ({
        key: model.id,
        value: model.id,
        label: formatModelOptionLabel(model),
      })),
    [models],
  );
  const hasSelectableModels = modelOptions.length > 0;
  const selectedModelIds = useMemo(
    () => normalizeModelIds(flow.state.modelIds),
    [flow.state.modelIds],
  );
  const recommendedIds = useMemo(
    () => new Set(modelOptions.map((item) => item.key)),
    [modelOptions],
  );
  // The handler below reads the mirror, not this value: arrows and the Space
  // that follows them arrive in one stdin read, against the render that
  // registered the handler.
  const {
    cursor: focus,
    cursorRef: focusRef,
    setCursor: setFocus,
  } = useBatchSafeCursor(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
  const [customText, setCustomText] = useState(() =>
    selectedModelIds
      .filter(
        (id) =>
          !recommendedIds.has(id) &&
          (recommendationSource !== 'provider' ||
            !provider.models?.some((model) => model.id === id) ||
            flow.state.explicitModelIds.includes(id)),
      )
      .join(', '),
  );
  // Keystrokes of one burst are handled against the render that registered the
  // handler, whose `checked` set is already stale by the second Space. The
  // mirror is written synchronously so each tick sees the previous one.
  const {
    value: checked,
    ref: checkedRef,
    setValue: setChecked,
  } = useBatchSafeState<ReadonlySet<string>>(
    () => new Set(selectedModelIds.filter((id) => recommendedIds.has(id))),
  );
  const [searchText, setSearchText] = useState('');

  const syncModelIds = useCallback(
    (custom: string, keys: ReadonlySet<string>) => {
      if (!syncChangesToFlow) {
        flow.clearModelIdsError();
        return;
      }
      flow.changeModelIds(
        uniqueIds([...normalizeModelIds(custom), ...keys]).join(', '),
      );
    },
    [flow, syncChangesToFlow],
  );

  const updateCustom = useCallback(
    (next: string) => {
      setCustomText(next);
      syncModelIds(next, checkedRef.current);
    },
    [syncModelIds, checkedRef],
  );

  // ink keeps this field in a TextInput whose buffer survives the list taking
  // focus, so the caret is still where it was left when Tab comes back. The
  // retry counter is the mount key: models is the last step of every preset
  // flow, so its Enter only fires the install, and a rejected install leaves
  // this very step mounted with the latch that Enter armed.
  const custom = useLineEdit(customText, updateCustom, retrySeq);
  const search = useLineEdit(searchText, setSearchText, retrySeq);

  const filtered = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return modelOptions;
    return modelOptions.filter((item) =>
      modelOptionSearchText(item).includes(query),
    );
  }, [modelOptions, searchText]);

  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  // The row's radio box owns four columns of the content width.
  const modelLabelWidth = Math.max(1, contentWidth - 4);
  const modelIdsError = flow.state.modelIdsError;
  const heading =
    recommendationSource === 'provider'
      ? t('Models · from the provider · {{count}} checked', {
          count: String(checked.size),
        })
      : MODELS_RECOMMENDED +
        (recommendationSource === 'fallback'
          ? t(' · provider list unavailable, showing built-ins')
          : '');
  const checkedNote =
    recommendationSource === 'provider'
      ? t('Checked models are applied on submit but not copied into the input.')
      : MODELS_CHECKED_NOTE;
  const emptyText =
    recommendationSource === 'provider' ? t('No models match.') : MODELS_EMPTY;
  const modelsHint =
    recommendationSource === 'provider'
      ? t(
          'Enter to submit, ↑↓/Tab to switch input, search, and models, Space to toggle models, Esc to go back',
        )
      : MODELS_HINT;
  // Every run the step paints besides the list rows, measured at the content
  // width so a wrapped run is charged the rows it occupies: the step's own
  // margin, the intro, the custom-ID input line, the checked-note, the
  // "Recommended models" heading, the search label and its input line, the
  // list's margin row, an armed error and the footer key legend. The shell's
  // rows and its own error come from the caller.
  const modelsChromeRows =
    window.baseChromeRows +
    // the step's own margin row
    1 +
    (1 + wrappedRows(MODELS_INTRO, contentWidth)) +
    // the custom-ID input line and its margin row
    2 +
    wrappedRows(checkedNote, contentWidth) +
    (1 + wrappedRows(heading, contentWidth)) +
    // the search label, and its input line, which carries no margin
    wrappedRows(MODELS_SEARCH, contentWidth) +
    1 +
    // the list's own margin row
    1 +
    (modelIdsError ? 1 + wrappedRows(modelIdsError, contentWidth) : 0) +
    (1 + wrappedRows(modelsHint, contentWidth)) +
    (filtered.length === 0 ? wrappedRows(emptyText, contentWidth) : 0);
  // ink's cap stays the ceiling; the region budget can only lower it. A row
  // is one physical row here — the list paints no margin between rows — so
  // the stride charges one, and the list's own margin row is chrome above.
  const maxItems = Math.min(
    MAX_MODELS_TO_SHOW,
    wizardListWindow(window.regionHeight, modelsChromeRows, filtered.length, 1),
  );
  const scrollOffset =
    focus < 0 || maxItems < 1
      ? 0
      : Math.max(0, Math.min(focus - maxItems + 1, filtered.length - maxItems));
  const visible = filtered.slice(scrollOffset, scrollOffset + maxItems);

  const toggleRecommended = useCallback(
    (id: string) => {
      const next = new Set(checkedRef.current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setChecked(next);
      syncModelIds(custom.text, next);
    },
    [custom, syncModelIds, checkedRef, setChecked],
  );

  const submit = useCallback(() => {
    if (
      flow.submitModelIds({
        modelIds: uniqueIds([
          ...normalizeModelIds(custom.text),
          ...checkedRef.current,
        ]),
      })
    ) {
      custom.settle();
    }
  }, [custom, flow, checkedRef]);

  useKeyboard((key) => {
    if (custom.settled) return;
    const o = toOriginalKey(key);
    const focused = focusRef.current;
    // The rows this render painted. A burst writes `focus` through its ref
    // while the window stays at the rendered one, so the keys below refuse a
    // row nothing painted: Space on it would toggle a model the user never
    // saw, and Enter submits the checked set.
    const isPainted = (index: number) =>
      index >= scrollOffset && index < scrollOffset + maxItems;
    if (focused >= 0) {
      if (o.name === 'tab') {
        setFocus(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
      } else if (o.name === 'up') {
        const next =
          focused <= 0 ? MODEL_SEARCH_INPUT_FOCUS_INDEX : focused - 1;
        if (next < 0 || isPainted(next)) setFocus(next);
      } else if (o.name === 'down') {
        const next = Math.max(0, Math.min(focused + 1, filtered.length - 1));
        if (isPainted(next)) setFocus(next);
      } else if (o.name === 'space') {
        const item = isPainted(focused) ? filtered[focused] : undefined;
        if (item) toggleRecommended(item.key);
      } else if (o.name === 'return') {
        submit();
      }
      return;
    }
    if (focused === MODEL_SEARCH_INPUT_FOCUS_INDEX) {
      if (o.name === 'up') {
        setFocus(MODEL_CUSTOM_INPUT_FOCUS_INDEX);
      } else if (o.name === 'tab' || o.name === 'down') {
        if (isPainted(0)) setFocus(0);
      } else if (o.name === 'return' || o.name === 'enter') {
        submit();
      } else if (keyMatchers[Command.CLEAR_INPUT](o)) {
        search.clear();
      } else if (!search.handleKey(o) && isPrintableKeyInput(key)) {
        search.insert(key.sequence);
      }
      return;
    }
    // Custom-ID input focus.
    if (o.name === 'tab' || o.name === 'down') {
      if (hasSelectableModels) setFocus(MODEL_SEARCH_INPUT_FOCUS_INDEX);
      return;
    }
    if (o.name === 'return' || o.name === 'enter') {
      submit();
      return;
    }
    if (keyMatchers[Command.CLEAR_INPUT](o)) {
      custom.clear();
      return;
    }
    if (!custom.handleKey(o) && isPrintableKeyInput(key)) {
      custom.insert(key.sequence);
    }
  });
  // Pastes land in whichever text field owns focus; while the recommended list
  // is focused there is no text field to receive them.
  usePaste((event: PasteEvent) => {
    const focused = focusRef.current;
    const target =
      focused === MODEL_CUSTOM_INPUT_FOCUS_INDEX
        ? custom
        : focused === MODEL_SEARCH_INPUT_FOCUS_INDEX
          ? search
          : null;
    if (!target) return;
    const text = normalizePastedText(decodePasteBytes(event.bytes));
    if (!text) return;
    event.preventDefault();
    target.insert(text);
  });

  if (!hasSelectableModels) {
    const defaultIds = (provider.models ?? [])
      .map((model) => model.id)
      .join(', ');
    return (
      <box flexDirection="column" marginTop={1}>
        {recommendationSource === 'fallback' &&
          provider.uiGroup === 'custom' && (
            <text fg={C.dim}>
              {t('Could not list models. Enter model IDs manually.')}
            </text>
          )}
        <box marginTop={1}>
          <text fg={C.dim}>
            {defaultIds
              ? t(
                  'Enter model IDs separated by commas. Examples: {{modelIds}}',
                  {
                    modelIds: defaultIds,
                  },
                )
              : t('Enter model IDs separated by commas.')}
          </text>
        </box>
        <InputLine
          value={customText}
          caret={custom.caret}
          placeholder={defaultIds || 'model-id-1, model-id-2'}
          active
        />
        {flow.state.modelIdsError && (
          <box marginTop={1}>
            <text fg={C.red}>{flow.state.modelIdsError}</text>
          </box>
        )}
        <box marginTop={1}>
          <text fg={C.dim}>{NAV_HINT_INPUT}</text>
        </box>
      </box>
    );
  }

  return (
    <box flexDirection="column" marginTop={1}>
      <box marginTop={1}>
        <text fg={C.dim}>{MODELS_INTRO}</text>
      </box>
      <InputLine
        value={customText}
        caret={custom.caret}
        placeholder="model-id"
        active={focus === MODEL_CUSTOM_INPUT_FOCUS_INDEX}
      />
      <box>
        <text fg={C.dim}>{checkedNote}</text>
      </box>
      <box marginTop={1}>
        <text fg={C.dim}>{heading}</text>
      </box>
      <box flexDirection="column">
        <text fg={C.dim}>{MODELS_SEARCH}</text>
        <InputLine
          value={searchText}
          caret={search.caret}
          placeholder="search"
          active={focus === MODEL_SEARCH_INPUT_FOCUS_INDEX}
          marginTop={0}
        />
      </box>
      <box flexDirection="column" marginTop={1}>
        {filtered.length === 0 ? (
          <text fg={C.dim}>{emptyText}</text>
        ) : (
          visible.map((item, visibleIndex) => {
            const modelIndex = scrollOffset + visibleIndex;
            const isFocused = focus === modelIndex;
            const isSelected = checked.has(item.key);
            const color = isFocused ? C.green : isSelected ? C.accent : C.text;
            return (
              <box key={item.key} flexDirection="row" alignItems="flex-start">
                <box minWidth={4} flexShrink={0}>
                  <text fg={color}>
                    {isSelected ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY}
                  </text>
                </box>
                <box flexGrow={1}>
                  {/* One charged physical row, so the label clips to the
                      columns the row leaves it instead of wrapping. */}
                  <text fg={color}>
                    {clipToWidth(item.label, modelLabelWidth)}
                  </text>
                </box>
              </box>
            );
          })
        )}
      </box>
      {flow.state.modelIdsError && (
        <box marginTop={1}>
          <text fg={C.red}>{flow.state.modelIdsError}</text>
        </box>
      )}
      <box marginTop={1}>
        <text fg={C.dim}>{modelsHint}</text>
      </box>
    </box>
  );
}

function AdvancedConfigStep({ flow }: { flow: ProviderSetupFlow }) {
  const {
    thinkingEnabled,
    modalityEnabled,
    modalityImage,
    modalityVideo,
    modalityAudio,
    modalityPdf,
    contextWindowSize,
    focusedConfigIndex,
  } = flow.state;
  const ctxIdx = modalityEnabled ? 6 : 2;
  const onCtxRow = focusedConfigIndex === ctxIdx;
  // One stdin read dispatches every key to the render that armed the handler,
  // so a ↓ followed by Ctrl+C would clear a row the ↓ already left. Mirror the
  // flow's index and advance it with the flow's own wraparound count.
  const focusRef = useRef(focusedConfigIndex);
  focusRef.current = focusedConfigIndex;
  const ctxField = useLineEdit(contextWindowSize, flow.changeContextWindowSize);
  useKeyboard((key) => {
    if (ctxField.settled) return;
    const o = toOriginalKey(key);
    // Focus-row navigation restricted to unambiguous shortcuts (ink parity:
    // a letter typed into the context-window field must not move the row).
    if (o.name === 'up' || (o.ctrl && o.name === 'p')) {
      focusRef.current =
        focusRef.current <= 0
          ? flow.advancedOptionCount - 1
          : focusRef.current - 1;
      flow.moveAdvancedFocusUp();
      return;
    }
    if (o.name === 'down' || (o.ctrl && o.name === 'n')) {
      focusRef.current =
        focusRef.current >= flow.advancedOptionCount - 1
          ? 0
          : focusRef.current + 1;
      flow.moveAdvancedFocusDown();
      return;
    }
    if (o.name === 'space') {
      // Space belongs to this row but is not a numeric edit.
      if (!onCtxRow) flow.toggleFocusedAdvancedOption();
      return;
    }
    if (o.name === 'return') {
      flow.submitAdvancedConfig();
      ctxField.settle();
      return;
    }
    if (focusRef.current === ctxIdx && keyMatchers[Command.CLEAR_INPUT](o)) {
      ctxField.clear();
      return;
    }
    if (
      focusRef.current === ctxIdx &&
      !ctxField.handleKey(o) &&
      isPrintableKeyInput(key)
    ) {
      ctxField.insert(key.sequence.replace(/[^0-9]/g, ''));
    }
  });
  // Only the context-window field accepts text; a paste while another row is
  // focused should not move any toggle.
  usePaste((event: PasteEvent) => {
    if (!onCtxRow) return;
    const text = normalizePastedText(decodePasteBytes(event.bytes));
    if (!text) return;
    event.preventDefault();
    ctxField.insert(text.replace(/[^0-9]/g, ''));
  });
  const checkmark = (v: boolean) => (v ? ICON.RADIO_FILLED : ICON.CIRCLE_EMPTY);
  const cursor = (index: number) => (focusedConfigIndex === index ? '›' : ' ');
  const rowFg = (index: number) =>
    focusedConfigIndex === index ? C.green : undefined;
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={C.text}>
        {t('Optional: configure advanced generation settings.')}
      </text>
      <box flexDirection="row" marginTop={1} paddingLeft={2}>
        <text
          id={`screen-reader-auth-toggle-${focusedConfigIndex === 0 ? 'focused' : 'unfocused'}-${thinkingEnabled ? 'on' : 'off'}`}
          fg={rowFg(0)}
        >
          {`${cursor(0)} ${checkmark(thinkingEnabled)} ${t('Enable thinking')}`}
        </text>
      </box>
      <box paddingLeft={4}>
        <text fg={C.dim}>
          {t(
            'Allows the model to perform extended reasoning before responding.',
          )}
        </text>
      </box>
      <box flexDirection="row" marginTop={1} paddingLeft={2}>
        <text
          id={`screen-reader-auth-toggle-${focusedConfigIndex === 1 ? 'focused' : 'unfocused'}-${modalityEnabled ? 'on' : 'off'}`}
          fg={rowFg(1)}
        >
          {`${cursor(1)} ${checkmark(modalityEnabled)} ${t('Enable modality')}`}
        </text>
      </box>
      <box paddingLeft={4}>
        <text fg={C.dim}>
          {t('Enables multimodal input capabilities (image, video, etc.).')}
        </text>
      </box>
      {modalityEnabled && (
        <box flexDirection="row" paddingLeft={6}>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 2 ? 'focused' : 'unfocused'}-${modalityImage ? 'on' : 'off'}`}
            fg={rowFg(2)}
          >{`${cursor(2)} ${checkmark(modalityImage)} Image  `}</text>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 3 ? 'focused' : 'unfocused'}-${modalityVideo ? 'on' : 'off'}`}
            fg={rowFg(3)}
          >{`${cursor(3)} ${checkmark(modalityVideo)} Video  `}</text>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 4 ? 'focused' : 'unfocused'}-${modalityAudio ? 'on' : 'off'}`}
            fg={rowFg(4)}
          >{`${cursor(4)} ${checkmark(modalityAudio)} Audio  `}</text>
          <text
            id={`screen-reader-auth-toggle-${focusedConfigIndex === 5 ? 'focused' : 'unfocused'}-${modalityPdf ? 'on' : 'off'}`}
            fg={rowFg(5)}
          >{`${cursor(5)} ${checkmark(modalityPdf)} PDF`}</text>
        </box>
      )}
      <box
        id={
          contextWindowSize
            ? 'screen-reader-input-line'
            : 'screen-reader-input-line-placeholder'
        }
        flexDirection="row"
        marginTop={1}
        paddingLeft={2}
      >
        <text
          fg={rowFg(ctxIdx)}
        >{`${cursor(ctxIdx)} ${t('Context window')}: `}</text>
        <FieldText
          value={contextWindowSize}
          caret={ctxField.caret}
          placeholder="auto"
          active={onCtxRow}
        />
      </box>
      <box paddingLeft={4}>
        <text fg={C.dim}>
          {t('Max input tokens (leave empty to auto-detect from model name).')}
        </text>
      </box>
      <box marginTop={1}>
        <text fg={C.dim}>
          {t(
            '↑↓ to navigate, Space to toggle, Enter to continue, Esc to go back',
          )}
        </text>
      </box>
    </box>
  );
}

function ReviewStep({ flow }: { flow: ProviderSetupFlow }) {
  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (o.name === 'return') flow.submit();
  });
  return (
    <box flexDirection="column" marginTop={1}>
      <text fg={C.text}>
        {t('The following JSON will be saved to settings.json:')}
      </text>
      <box marginTop={1}>
        {flow.state.previewError ? (
          <text fg={C.red}>{flow.state.previewError}</text>
        ) : (
          <text fg={C.text}>{flow.state.previewJson}</text>
        )}
      </box>
      <box marginTop={1}>
        <text fg={C.dim}>{t('Enter to save, Esc to go back')}</text>
      </box>
    </box>
  );
}

function SetupSteps({
  flow,
  retrySeq,
  window,
}: {
  flow: ProviderSetupFlow;
  retrySeq: number;
  window: StepWindow;
}) {
  const { provider, step } = flow.state;
  if (!provider || !step) return null;
  switch (step) {
    case 'protocol':
      return <ProtocolStep flow={flow} window={window} />;
    case 'wireApi':
      return <ApiStep flow={flow} window={window} />;
    case 'baseUrl':
      return Array.isArray(provider.baseUrl) ? (
        <BaseUrlSelectStep provider={provider} flow={flow} window={window} />
      ) : (
        <BaseUrlInputStep
          flow={flow}
          documentationUrl={resolveDocumentationUrl(
            provider,
            flow.state.baseUrl,
          )}
          retrySeq={retrySeq}
        />
      );
    case 'apiKey':
      return <ApiKeyStep provider={provider} flow={flow} retrySeq={retrySeq} />;
    case 'models':
      if (
        provider.supportsModelDiscovery ||
        (provider.uiGroup === 'custom' &&
          [AuthType.USE_OPENAI, AuthType.USE_ANTHROPIC].includes(
            flow.state.protocol,
          ))
      ) {
        return (
          <DiscoveringModelsStep
            provider={provider}
            flow={flow}
            retrySeq={retrySeq}
            window={window}
          />
        );
      }
      return (
        <ModelsStep
          provider={provider}
          flow={flow}
          retrySeq={retrySeq}
          window={window}
        />
      );
    case 'advancedConfig':
      return <AdvancedConfigStep flow={flow} />;
    case 'review':
      return <ReviewStep flow={flow} />;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// AuthDialog
// ---------------------------------------------------------------------------

type AuthDialogProps = {
  config?: Config;
  settings: LoadedSettings;
  onClose: () => void;
  /** Append a command-style message to the chat history (success feedback). */
  notify?: (
    text: string,
    presentation?: HistoryItemInfo['presentation'],
  ) => void;
  /** Startup auth failure surfaced by the auto-open (U-6); null when the
   * dialog opened because no auth type is configured. */
  initialError?: string;
  openedViaCommand?: boolean;
  /** The popup region's row budget; the wizard's radio lists window from it. */
  availableTerminalHeight?: number;
};

export function OpenTuiAuthDialog(props: AuthDialogProps) {
  // Without a live config (settings-only mount) there is nothing to connect:
  // keep the pre-flow read-only summary instead of a broken wizard.
  if (!props.config) {
    return (
      <Shell title={t('Auth')} onClose={props.onClose} shrinkable>
        <box flexDirection="column" marginTop={1}>
          <text fg={C.dim}>
            {t('Credentials resolved from settings/env; use /model to switch.')}
          </text>
        </box>
      </Shell>
    );
  }
  return <AuthDialogFlow {...props} config={props.config} />;
}

function SubscriptionWaitingIndicator({
  screenReader = false,
}: {
  screenReader?: boolean;
}) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    // The spinner glyph would change the row's text every tick, defeating the
    // writer's byte-identical suppression on the screen-reader live lane.
    if (screenReader) return;
    const timer = setInterval(
      () => setFrame((current) => (current + 1) % SPINNER_FRAMES.length),
      SPINNER_INTERVAL_MS,
    );
    return () => clearInterval(timer);
  }, [screenReader]);
  return (
    <text id="screen-reader-live-auth-waiting">
      {screenReader ? null : (
        <>
          <span fg={C.accent}>{SPINNER_FRAMES[frame]}</span>{' '}
        </>
      )}
      {t('Waiting for sign-in…')}
    </text>
  );
}

function SubscriptionView({
  onBack,
  onModelSelectionRequired,
  onSwitchProvider,
  suppressBrowserLaunch,
  availableTerminalHeight,
  onConnect,
  screenReader,
}: {
  onBack: () => void;
  onModelSelectionRequired: () => void;
  onSwitchProvider: () => void;
  onConnect?: (signal: AbortSignal, authorizationUrl: string) => Promise<void>;
  suppressBrowserLaunch?: boolean;
  availableTerminalHeight?: number;
  screenReader?: boolean;
}) {
  const flow = useSubscription({
    suppressBrowserLaunch,
    onActivate: onConnect,
  });
  const { state } = flow;
  const back = () => {
    flow.cancel();
    if (flow.modelSelectionRequired) onModelSelectionRequired();
    else onBack();
  };
  const renderer = useRenderer();
  useLayoutEffect(() => {
    const onRaw = (seq: string) => {
      if (seq !== '\x1b') return false;
      back();
      return true;
    };
    renderer.addInputHandler(onRaw);
    return () => renderer.removeInputHandler(onRaw);
  });
  const { cursor, cursorRef, setCursor } = useBatchSafeCursor();
  const actions = [
    ...(state.status === 'ready' &&
    flow.connectionError !== undefined &&
    !flow.modelSelectionRequired
      ? [
          {
            key: 'retry',
            value: 'retry',
            label: t('Retry'),
            disabled: flow.connecting,
            run: () => void flow.connect(),
          },
        ]
      : []),
    ...(state.status === 'query-error' ||
    (state.status === 'purchase-required' && flow.canCheckAgain)
      ? [
          {
            key: 'check',
            value: 'check',
            label: t('Retry Connection'),
            disabled: flow.checking,
            run: flow.checkAgain,
          },
        ]
      : []),
    ...(state.status === 'purchase-required' && !flow.canCheckAgain
      ? [
          {
            key: 'plans',
            value: 'plans',
            label: t('View Plans'),
            description: t('Opens the Qwen Code plans page in your browser'),
            run: flow.openPlans,
          },
          {
            key: 'provider',
            value: 'provider',
            label: t('Switch Provider'),
            description: t('Choose another model provider'),
            run: () => {
              flow.cancel();
              onSwitchProvider();
            },
          },
        ]
      : []),
    ...(state.status === 'purchase-required'
      ? [
          {
            key: 'account',
            value: 'account',
            label: t('Use another account'),
            run: () => void flow.switchAccount(),
          },
        ]
      : []),
  ];
  const purchase = state.status === 'purchase-required';
  const lines = purchase
    ? [
        t('Signed in as {{email}} (Qwen {{plan}})', {
          email: flow.email,
          plan: state.plan,
        }),
        t('Qwen Code is included with Qwen Plus and Pro'),
        t(
          "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.",
          { plan: state.plan },
        ),
        flow.checking
          ? t('Checking your subscription…')
          : (state.message ??
            t('Waiting for your subscription to become active…')),
      ]
    : state.status === 'ready'
      ? [flow.connectionError ?? t('Loading models from provider…')]
      : state.status === 'query-error'
        ? [flow.checking ? t('Checking your subscription…') : state.message]
        : [];
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const footer = actions.length
    ? t('Enter to select, ↑↓ to navigate · Esc to close')
    : t('Esc to go back');
  const baseRows =
    shellBodyChromeRows(t('Qwen Subscription'), contentWidth) +
    wrappedRows(footer, contentWidth);
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const compact =
    wizardListWindow(
      regionHeight,
      baseRows +
        lines.reduce((sum, line) => sum + wrappedRows(line, contentWidth), 0),
      actions.length,
      2,
    ) < 1;
  const visibleLines = compact ? lines.slice(-1) : lines;
  const menuWindow = wizardListWindow(
    regionHeight,
    baseRows +
      visibleLines.reduce(
        (sum, line) => sum + wrappedRows(line, contentWidth),
        0,
      ),
    actions.length,
    2,
  );
  const selected = Math.min(cursor, actions.length - 1);
  const authorizationUrl = flow.deviceAuth?.verification_uri_complete;
  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (state.status === 'error' || state.status === 'timeout') {
      back();
    } else if (o.ctrl && o.name === 'c') {
      back();
    } else if (state.status === 'waiting') {
      if (o.name === 'c' && !o.ctrl && !o.meta && authorizationUrl) {
        void copyToClipboard(authorizationUrl).catch(() => undefined);
      }
    } else if (menuWindow > 0) {
      if (o.name === 'up' || o.name === 'down') {
        setCursor(
          findNextEnabledIndex(
            actions,
            Math.min(cursorRef.current, actions.length - 1),
            o.name,
          ),
        );
      } else if (o.name === 'return') {
        const action = actions[Math.min(cursorRef.current, actions.length - 1)];
        if (action && !action.disabled) action.run();
      }
    }
  });
  return (
    <Shell title={t('Qwen Subscription')} onClose={back} borderStyle="single">
      {state.status === 'waiting' ? (
        <box flexDirection="column" marginTop={1}>
          <text>
            {t(
              'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.',
            )}
          </text>
          {authorizationUrl && (
            <>
              <text fg={C.dim}>{t("If the browser didn't open, visit:")}</text>
              <text fg={C.purple} attributes={8}>
                {authorizationUrl}
              </text>
            </>
          )}
          <box marginTop={1}>
            <SubscriptionWaitingIndicator screenReader={screenReader} />
          </box>
          <box marginTop={1}>
            <text fg={C.dim}>{t('c to copy link · Esc to cancel')}</text>
          </box>
        </box>
      ) : state.status === 'error' || state.status === 'timeout' ? (
        <box flexDirection="column" gap={1}>
          <text fg={C.red}>
            {t(
              state.status === 'error'
                ? 'Qwen OAuth Authentication Error'
                : 'Qwen OAuth Authentication Timeout',
            )}
          </text>
          <text>{state.message}</text>
          <text>
            {t('Press any key to return to authentication type selection.')}
          </text>
        </box>
      ) : (
        <box flexDirection="column">
          {visibleLines.map((line, i) => (
            <text key={i}>{line}</text>
          ))}
          <RadioList
            items={actions}
            cursor={selected}
            offset={getSelectionScrollOffset(
              selected,
              actions.length,
              menuWindow,
            )}
            maxItems={menuWindow}
          />
          <text>{footer}</text>
        </box>
      )}
    </Shell>
  );
}

function AuthDialogFlow({
  config,
  settings,
  onClose,
  notify,
  initialError,
  openedViaCommand,
  availableTerminalHeight,
}: AuthDialogProps & { config: Config }) {
  const [errorMessage, setErrorMessage] = useState<string | null>(
    initialError ?? null,
  );
  const mainItems: RadioItem[] = [
    {
      key: 'QWEN_SUBSCRIPTION',
      label: t('Qwen Account with Subscription'),
      isNew: true,
      description: t(
        'Unlock Qwen Code + Agent with Plus/Pro Plan at chat.qwen.ai',
      ),
      value: 'QWEN_SUBSCRIPTION',
    },
    ...MAIN_ITEMS,
  ];

  // Every text field latches itself shut on the Enter that submits it, and only
  // a mount-key change clears that latch. On the last step the submit is async,
  // so a rejected install — or one that saved service models without a
  // conversation model — leaves the very same step on screen with every key
  // dead. Bumping this hands the field back.
  const [retrySeq, setRetrySeq] = useState(0);
  // The verdict lands whenever the install finishes, which can be after the user
  // has Esc'd back to an earlier field. Re-arming there would re-seed a field
  // that never submitted and discard the caret parked in it, so only the step
  // that fired the install may bump.
  const stepRef = useRef<SetupStep | null>(null);
  const [viewLevel, setViewLevel] = useState<ViewLevel>('main');
  const [_viewStack, setViewStack] = useState<ViewLevel[]>([]);
  const [mainIndex, setMainIndex] = useState(0);
  const [subMenuIndex, setSubMenuIndex] = useState<Record<string, number>>({});

  // -- Submit (useAuth.handleProviderSubmit parity: same install-plan write
  // path, feedback message and auth telemetry; dialog-local error surface) --

  const handleProviderSubmit = useCallback(
    async (providerConfig: ProviderConfig, inputs: ProviderSetupInputs) => {
      let protocol = inputs.protocol ?? providerConfig.protocol;
      const stepAtSubmit = stepRef.current;
      const reArmField = () => {
        if (stepRef.current === stepAtSubmit) setRetrySeq((n) => n + 1);
      };
      try {
        const plan = buildInstallPlan(
          providerConfig,
          inputs,
          getModelsForProviderProtocol(
            settings.merged.modelProviders,
            inputs.protocol ?? providerConfig.protocol,
            settings.merged.providerProtocol,
          ),
          {
            authType: settings.merged.security?.auth?.selectedType,
            id: settings.merged.model?.name,
            baseUrl: settings.merged.model?.baseUrl,
          },
        );
        protocol = plan.authType;
        await applyProviderInstallPlan(plan, {
          settings: createLoadedSettingsAdapter(settings),
          reloadModelProviders: (mp) => config.reloadModelProvidersConfig(mp),
          syncAuthState: (authType, modelId, baseUrl) =>
            config.syncModelSelection(authType, modelId, baseUrl),
          refreshAuth: (authType) => config.refreshAuth(authType),
        });
        if (!plan.modelSelection && !config.getAuthType()) {
          setErrorMessage(
            t(
              'Service models saved. Configure a conversation model to start chatting.',
            ),
          );
          reArmField();
          return;
        }
        notify?.(
          !plan.modelSelection
            ? t('Service models saved.')
            : t(
                'Successfully configured {{provider}}. Use /model to switch models.',
                {
                  provider: providerConfig.label,
                },
              ),
        );
        if (plan.modelSelection)
          logAuth(config, new AuthEvent(protocol, 'manual', 'success'));
        onClose();
      } catch (error) {
        const msg = t('Failed to authenticate. Message: {{message}}', {
          message: getErrorMessage(error),
        });
        setErrorMessage(msg);
        reArmField();
        logAuth(config, new AuthEvent(protocol, 'manual', 'error', msg));
      }
    },
    [settings, config, notify, onClose],
  );

  const setupFlow = useProviderSetupFlow(
    handleProviderSubmit,
    settings.merged.modelProviders,
    settings.merged.providerProtocol,
    {
      authType: settings.merged.security?.auth?.selectedType,
      id: settings.merged.model?.name,
      baseUrl: settings.merged.model?.baseUrl,
    },
    getRawModelProviders(settings),
  );
  stepRef.current = setupFlow.state.step;

  // -- Navigation (AuthDialog parity) ---------------------------------------

  const clearErrors = useCallback(() => setErrorMessage(null), []);

  const pushView = useCallback(
    (view: ViewLevel) => {
      setViewStack((prev) => [...prev, viewLevel]);
      setViewLevel(view);
    },
    [viewLevel],
  );

  const goBack = useCallback(() => {
    clearErrors();
    if (viewLevel === 'provider-setup') {
      if (setupFlow.goBack()) return;
    }
    setViewStack((prev) => {
      const next = [...prev];
      const parent = next.pop() ?? 'main';
      setViewLevel(parent);
      return next;
    });
  }, [viewLevel, setupFlow, clearErrors]);

  // -- Sub-menu items ---------------------------------------------------------

  const qwencloudItems = useMemo(
    () => QWENCLOUD_PROVIDERS.map(providerToItem),
    [],
  );
  const alibabaItems = useMemo(() => ALIBABA_PROVIDERS.map(providerToItem), []);
  const thirdPartyItems = useMemo(
    () => THIRD_PARTY_PROVIDERS.map(providerToItem),
    [],
  );

  const existingEnv = (settings.merged.env ?? {}) as Record<string, string>;

  // The saved route and ids the wizard reopens with. Both must come from the
  // same lookup: seeding the ids of a Responses install while the API step
  // defaults to Chat Completions would restamp them onto the other wire.
  const findSavedModels = (providerConfig: ProviderConfig) =>
    findExistingProviderModels(
      providerConfig,
      settings.merged.modelProviders,
      settings.merged.providerProtocol,
      {
        authType: settings.merged.security?.auth?.selectedType,
        id: settings.merged.model?.name,
        baseUrl: settings.merged.model?.baseUrl,
      },
    );

  const getExistingModelIds = (providerConfig: ProviderConfig): string[] => {
    const saved = findSavedModels(providerConfig);
    if (!saved) return [];
    return saved.models.map((m) => m.id);
  };

  const handleProviderSelect = useCallback(
    (providerId: string) => {
      clearErrors();
      const providerConfig = findProviderById(providerId);
      if (!providerConfig) return;
      setupFlow.start(
        providerConfig,
        findSavedModels(providerConfig)?.protocol,
        existingEnv,
        getExistingModelIds(providerConfig),
      );
      pushView('provider-setup');
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clearErrors, setupFlow, pushView, settings],
  );

  const subMenus: Record<string, RadioItem[]> = {
    'qwencloud-select': qwencloudItems,
    'alibaba-select': alibabaItems,
    'thirdparty-select': thirdPartyItems,
  };
  const activeSubMenu = subMenus[viewLevel];

  // -- Main menu select -------------------------------------------------------

  const handleMainSelect = useCallback(
    (value: MainOption) => {
      clearErrors();
      switch (value) {
        case 'QWEN_SUBSCRIPTION':
          pushView('subscription');
          break;
        case 'QWENCLOUD':
          pushView('qwencloud-select');
          break;
        case 'ALIBABA_MODELSTUDIO':
          pushView('alibaba-select');
          break;
        case 'THIRD_PARTY_PROVIDERS':
          pushView('thirdparty-select');
          break;
        case 'CUSTOM_PROVIDER':
          setupFlow.start(
            customProvider,
            findSavedModels(customProvider)?.protocol,
            existingEnv,
            getExistingModelIds(customProvider),
          );
          pushView('provider-setup');
          break;
        default:
          break;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clearErrors, pushView, setupFlow, settings],
  );

  // -- Keyboard: main / sub-menu lists --------------------------------------

  const mainCursor = mainIndex;
  const subCursor = activeSubMenu ? (subMenuIndex[viewLevel] ?? 0) : 0;
  // A burst of keys reaches the handler registered by the last render, so the
  // cursors it reads must be written synchronously by the movers below.
  const mainCursorRef = useRef(mainCursor);
  mainCursorRef.current = mainCursor;
  const subCursorRef = useRef(subCursor);
  subCursorRef.current = subCursor;
  const moveMain = (index: number) => {
    mainCursorRef.current = index;
    setMainIndex(index);
  };
  const moveSub = (index: number) => {
    subCursorRef.current = index;
    setSubMenuIndex((prev) => ({ ...prev, [viewLevel]: index }));
  };

  // -- Region windows (F5-1: the list-carrying wizard stays unshrinkable) ---

  // The lists window from the region instead of letting a short one squeeze
  // them mid-rows while the keys keep committing rows nothing painted. The
  // frame then fits the region by construction, so it keeps flexShrink 0 —
  // the shrink opt-in is the static bodies' (the no-config summary, trust),
  // whose blank rows a short region sheds the way ink's dialogs shed them.
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);
  const viewTitle = useMemo(() => {
    if (viewLevel !== 'provider-setup') {
      return (VIEW_TITLES[viewLevel] ?? VIEW_TITLES['main'])();
    }
    const p = setupFlow.state.provider;
    if (!p) return t('Provider Setup');
    const flowTitle = t(p.uiLabels?.flowTitle ?? p.label);
    const { stepIndex, totalSteps, step } = setupFlow.state;
    return t('{{flowTitle}} · Step {{step}}/{{total}} · {{stepLabel}}', {
      flowTitle,
      step: String(stepIndex),
      total: String(totalSteps),
      stepLabel: getStepLabel(step, p),
    });
  }, [viewLevel, setupFlow.state]);
  const regionHeight = clampDialogHeight(availableTerminalHeight);
  const tosLabel = `${t('Terms of Services and Privacy Notice')}:`;
  const tosUrl =
    'https://qwenlm.github.io/qwen-code-docs/en/users/support/tos-privacy/';
  // Chrome charged ahead of every windowed list: the Shell's own rows plus
  // the rows the view's other runs paint. The Shell's title, the hint and an
  // armed error are measured at the content width, so a wrapped run is
  // charged the rows it occupies; the main view also carries the clipped
  // rule and the terms runs.
  const shellChromeRows = shellBodyChromeRows(viewTitle, contentWidth);
  const hintRows = 1 + wrappedRows(NAV_HINT_SELECT, contentWidth);
  const errorRows = errorMessage
    ? 1 + wrappedRows(errorMessage, contentWidth)
    : 0;
  const listChromeRows = shellChromeRows + hintRows + errorRows;
  const fullMainChromeRows =
    shellChromeRows +
    2 +
    1 +
    wrappedRows(tosLabel, contentWidth) +
    wrappedRows(tosUrl, contentWidth) +
    errorRows;
  // The wizard is the first-run setup, not an optional picker: when the
  // full main-view chrome leaves the list no row, the rule and the ToS
  // block shed instead of the last item (they reappear as soon as the
  // region pays for them), and the zero-row refusal below covers only what
  // even the shed chrome cannot pay.
  const shedMainFooter =
    wizardListWindow(regionHeight, fullMainChromeRows, mainItems.length, 2) < 1;
  // Below even the shed chrome's first item the list's own margin row sheds
  // too: the frame must fit the region, and the alternative is a dead dialog
  // — a zero-row window refuses every list key while the must-connect gate
  // and the error swallow keep Esc from leaving.
  const shedMainMargin =
    shedMainFooter &&
    wizardListWindow(
      regionHeight,
      shellChromeRows + errorRows,
      mainItems.length,
      2,
    ) < 1;
  const mainChromeRows =
    (shedMainFooter ? shellChromeRows + errorRows : fullMainChromeRows) -
    (shedMainMargin ? 1 : 0);
  const listWindow: StepWindow = {
    regionHeight,
    chromeRows: listChromeRows,
    baseChromeRows: shellChromeRows + errorRows,
  };
  const mainWindow = wizardListWindow(
    regionHeight,
    mainChromeRows,
    mainItems.length,
    2,
  );
  const mainOffset = getSelectionScrollOffset(
    mainCursor,
    mainItems.length,
    mainWindow,
  );
  const subMenuItems = activeSubMenu ?? [];
  const subWindow = wizardListWindow(
    regionHeight,
    listChromeRows,
    subMenuItems.length,
    2,
  );
  const subOffset = getSelectionScrollOffset(
    subCursor,
    subMenuItems.length,
    subWindow,
  );

  useKeyboard((key) => {
    const o = toOriginalKey(key);
    if (viewLevel === 'main') {
      // A zero-row window paints no row the keys could address; Esc belongs
      // to the raw-input handler, not this list.
      if (mainWindow < 1) return;
      if (o.name === 'up' || o.name === 'down') {
        moveMain(
          findNextEnabledIndex(mainItems, mainCursorRef.current, o.name),
        );
      } else if (o.name === 'return') {
        const item = mainItems[mainCursorRef.current];
        if (item) handleMainSelect(item.value as MainOption);
      }
      return;
    }
    if (activeSubMenu) {
      if (subWindow < 1) return;
      const items = activeSubMenu;
      if (o.name === 'up' || o.name === 'down') {
        moveSub(findNextEnabledIndex(items, subCursorRef.current, o.name));
      } else if (o.name === 'return') {
        const item = items[subCursorRef.current];
        if (item) handleProviderSelect(item.value);
      }
    }
  });

  // -- Esc (raw input, consumed before parsed-key dispatch) -----------------

  const renderer = useRenderer();
  useLayoutEffect(() => {
    const onRaw = (seq: string): boolean => {
      if (seq !== '\x1b') return false;
      if (viewLevel === 'subscription') return false;
      if (viewLevel !== 'main') {
        goBack();
        return true;
      }
      // A main window that paints no row is a dead dialog: the list keys are
      // refused, so the must-connect gate and the error swallow would wedge
      // it shut — Esc closes it instead.
      if (mainWindow < 1) {
        onClose();
        return true;
      }
      if (openedViaCommand) {
        onClose();
        return true;
      }
      // The swallow is for an error the dialog armed itself; a boot-seeded
      // initialError must fall through, or the auto-opened dialog could never
      // be dismissed with Esc.
      if (initialError && errorMessage === initialError) {
        // ...and falling through means reaching the unauthenticated arm when
        // no auth type exists yet, which would overwrite the boot diagnostic
        // with the must-connect message and wedge the dialog shut (R2-1).
        onClose();
        return true;
      }
      if (errorMessage) return true;
      if (config.getAuthType() === undefined) {
        setErrorMessage(
          t(
            'You must connect a provider to proceed. Press Ctrl+C again to exit.',
          ),
        );
        return true;
      }
      onClose();
      return true;
    };
    renderer.addInputHandler(onRaw);
    return () => renderer.removeInputHandler(onRaw);
  }, [
    renderer,
    viewLevel,
    goBack,
    errorMessage,
    initialError,
    openedViaCommand,
    config,
    onClose,
    mainWindow,
  ]);

  // -- Render -------------------------------------------------------------------

  if (viewLevel === 'subscription') {
    return (
      <SubscriptionView
        availableTerminalHeight={availableTerminalHeight}
        suppressBrowserLaunch={config.isBrowserLaunchSuppressed()}
        screenReader={config.getScreenReader()}
        onBack={goBack}
        onModelSelectionRequired={onClose}
        onConnect={async (signal, authorizationUrl) => {
          const info = await activateSubscription(settings, config, signal);
          signal.throwIfAborted();
          notify?.(
            subscriptionSuccessMessage(
              info,
              config.getModel(),
              authorizationUrl,
            ),
            'subscription-success',
          );
          onClose();
        }}
        onSwitchProvider={() => {
          clearErrors();
          setViewStack([]);
          setViewLevel('main');
        }}
      />
    );
  }

  return (
    <Shell title={viewTitle} onClose={onClose} borderStyle="single">
      {viewLevel === 'main' && (
        <>
          <RadioList
            items={mainItems}
            cursor={mainCursor}
            offset={mainOffset}
            maxItems={mainWindow}
            marginTop={shedMainMargin ? 0 : 1}
          />
          {!shedMainFooter && (
            <>
              <box marginTop={1}>
                <text fg={C.borderDefault}>
                  {clipToWidth('─'.repeat(80), contentWidth)}
                </text>
              </box>
              <box marginTop={1}>
                <text fg={C.text}>{tosLabel}</text>
              </box>
              <box>
                <text fg={C.dim} attributes={8}>
                  {tosUrl}
                </text>
              </box>
            </>
          )}
        </>
      )}

      {activeSubMenu && (
        <>
          <RadioList
            items={activeSubMenu}
            cursor={subCursor}
            offset={subOffset}
            maxItems={subWindow}
          />
          <box marginTop={1}>
            <text fg={C.dim}>{NAV_HINT_SELECT}</text>
          </box>
        </>
      )}

      {viewLevel === 'provider-setup' && (
        <SetupSteps flow={setupFlow} retrySeq={retrySeq} window={listWindow} />
      )}

      {errorMessage && (
        <box marginTop={1}>
          <text fg={C.red}>{errorMessage}</text>
        </box>
      )}
    </Shell>
  );
}
