/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  CommandContext,
  OpenDialogActionReturn,
  MessageActionReturn,
  SubmitPromptActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import {
  applyGenerationModel,
  buildModelSelectionKey,
  encodeGenerationModelSelector,
} from '../models/model-selection.js';
import {
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import {
  persistSubscriptionModel,
  prepareSubscriptionModelPersistence,
} from '../../config/subscription-model-persistence.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { MessageType } from '../types.js';
import { getPersistScopeForModelSelection } from '../../config/modelProvidersScope.js';
import type { AvailableModel, Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  isImageCapable,
  VISION_BRIDGE_TIMEOUT_MS,
} from '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js';
import {
  listVideoGenerationModels,
  findVideoGenerationModel,
} from '@qwen-code/qwen-code-core/models/video-generation-capability.js';
import { isImageGenerationCapable } from '@qwen-code/qwen-code-core/models/image-generation-capability.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import {
  RUNTIME_SNAPSHOT_PREFIX,
  stripRuntimeSnapshotPrefix,
} from '@qwen-code/qwen-code-core/utils/runtimeModelPrefix.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import {
  ACP_ROUTE_ID_PREFIX,
  isInlineModelOverrideAllowed,
  parseAcpModelOption,
  publicProviderBaseUrl,
  resolveAcpFastModelSelector,
} from '../../utils/acpModelUtils.js';
import { formatAuxModelSelectorForDisplay } from '../../utils/aux-model-selector.js';
import {
  refreshSubscriptionCatalog,
  isSubscriptionSceneModel,
} from '../../utils/refresh-subscription-catalog.js';
import { recordDaemonSessionModelFromConfig } from '../../acp-integration/session-model-persistence.js';
import {
  modelAuthPolicyError,
  switchPrimaryModel,
} from '../models/primary-model-switch.js';
import {
  formatUnsupportedVoiceModelMessage,
  isSelectableVoiceModel,
  findVoiceModels,
  getVoiceModelSelector,
} from '../voice/voice-model.js';

const MAIN_MODEL_CONFIGURATION_HINT =
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.';

const FAST_MODEL_CONFIGURATION_HINT =
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --fast without a model to choose from configured models.';

const VISION_MODEL_CONFIGURATION_HINT =
  'Configure an image-capable model in settings.modelProviders and ensure the required environment variables are set. Run /model --vision <model-id> to set it, or leave it unset to auto-pick a same-provider vision model.';

const COMPACTION_MODEL_CONFIGURATION_HINT =
  'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --compaction without a model to choose from configured models.';

const IMAGE_MODEL_CONFIGURATION_HINT =
  'Configure a model with supportsImageGeneration: true (or legacy imageOnly: true), baseUrl, and envKey in settings.modelProviders. Run /model --image <model-id> to select it.';

const MODEL_PICKER_FLAGS = [
  'fast',
  'voice',
  'vision',
  'compaction',
  'image',
  'video',
  'project',
  'global',
] as const;
const MODEL_PICKER_FLAG_PATTERN = `(?:${MODEL_PICKER_FLAGS.join('|')})`;
const MODEL_PICKER_ONLY_PATTERN = new RegExp(
  `^(?:\\s*--${MODEL_PICKER_FLAG_PATTERN})*\\s*$`,
);

export function isPickerOnlyModelInvocation(args: string): boolean {
  return MODEL_PICKER_ONLY_PATTERN.test(args);
}

const VISION_TIMEOUT_FLAG_PATTERN =
  /(?:^|\s)--timeout(?=\s|$)(?:\s+(?!--)(\S+))?/;

function isVisionArgs(args: string): boolean {
  return args === '--vision' || args.startsWith('--vision ');
}

/**
 * Splits `--timeout <value>` out of a `/model --vision` invocation, in any
 * position. Other invocations are returned untouched so an inline
 * `<model-id> <prompt>` keeps a literal `--timeout` in its prompt.
 */
function extractVisionTimeoutFlag(args: string): {
  args: string;
  timeoutFlag: RegExpExecArray | null;
} {
  const timeoutFlag = VISION_TIMEOUT_FLAG_PATTERN.exec(args);
  const remaining = timeoutFlag
    ? args.replace(timeoutFlag[0], ' ').trim()
    : args;
  return timeoutFlag && isVisionArgs(remaining)
    ? { args: remaining, timeoutFlag }
    : { args, timeoutFlag: null };
}

function parseVisionTimeoutMs(value: string | undefined): number | undefined {
  const match = value ? /^(\d+)(s|ms)?$/.exec(value) : null;
  if (!match) return undefined;
  const timeoutMs = Number(match[1]) * (match[2] === 'ms' ? 1 : 1000);
  return timeoutMs > 0 && timeoutMs <= 2_147_483_647 ? timeoutMs : undefined;
}

function formatVisionTimeout(timeoutMs: number): string {
  return timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}s` : `${timeoutMs}ms`;
}

/**
 * Parse --project / --global scope flags from the argument string.
 * Returns the resolved scope override and the remaining args with flags stripped.
 */
function parseScopeFlags(args: string): {
  scopeOverride: SettingScope | undefined;
  remaining: string;
  hasProject: boolean;
  hasGlobal: boolean;
} {
  let scopeOverride: SettingScope | undefined;
  let remaining = args;
  const hasProject = /(?:^|\s)--project(?:\s|$)/.test(remaining);
  const hasGlobal = /(?:^|\s)--global(?:\s|$)/.test(remaining);

  if (hasProject) {
    scopeOverride = SettingScope.Workspace;
    remaining = remaining.replace(/(?:^|\s)--project(?:\s|$)/, ' ').trim();
  } else if (hasGlobal) {
    scopeOverride = SettingScope.User;
    remaining = remaining.replace(/(?:^|\s)--global(?:\s|$)/, ' ').trim();
  }

  return { scopeOverride, remaining, hasProject, hasGlobal };
}

function resolveScope(
  settings: LoadedSettings,
  scopeOverride: SettingScope | undefined,
): SettingScope {
  return scopeOverride ?? getPersistScopeForModelSelection(settings);
}

function persistScopeSpread(
  scopeOverride: SettingScope | undefined,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
): { persistScope: 'workspace' } | { persistScope: 'user' } | {} {
  if (scopeOverride === SettingScope.Workspace)
    return { persistScope: 'workspace' as const };
  if (scopeOverride === SettingScope.User)
    return { persistScope: 'user' as const };
  return {};
}

/**
 * `/model --fast <id>` prints and accepts the selector half of a persisted
 * `authType:id\0<baseUrl>` pin; re-entering that printed value must not
 * silently drop the live endpoint pin and rebind the first same-id registry
 * entry (#12760). Keep the pinned setting when it names the same model; an
 * argument carrying its own `\0` endpoint, or naming a different model, is
 * persisted as given.
 */
function preservedAuxModelSetting(
  persisted: unknown,
  modelName: string,
  selector: { authType?: AuthType; modelId: string },
): string {
  if (
    typeof persisted !== 'string' ||
    !persisted.includes('\0') ||
    modelName.includes('\0')
  ) {
    return modelName;
  }
  try {
    const pinned = resolveModelId(persisted.trim().split('\0', 1)[0]);
    if (
      pinned?.modelId === selector.modelId &&
      (!selector.authType ||
        !pinned?.authType ||
        pinned.authType === selector.authType)
    ) {
      return persisted;
    }
  } catch {
    // An unparseable pin is not preserved.
  }
  return modelName;
}

function persistSetting(
  settings: LoadedSettings,
  path: string,
  value: unknown,
  scopeOverride?: SettingScope,
): void {
  settings.setValue(resolveScope(settings, scopeOverride), path, value);
}

async function switchMainModel(
  config: Config,
  settings: LoadedSettings,
  currentAuthType: AuthType,
  parsed: ReturnType<typeof parseAcpModelOption>,
  scopeOverride?: SettingScope,
  persistSelection = true,
): Promise<string> {
  // A snapshot ID is only valid in this process, so settings get the bare ID.
  const bareModelId = stripRuntimeSnapshotPrefix(parsed.modelId);
  if (persistSelection)
    prepareSubscriptionModelPersistence(
      settings,
      config,
      `${parsed.authType ?? currentAuthType}:${bareModelId}`,
      resolveScope(settings, scopeOverride),
    );
  if (parsed.authType) {
    await switchPrimaryModel(
      config,
      settings,
      parsed.authType,
      parsed.modelId,
      parsed.authType === AuthType.QWEN_OAUTH &&
        (parsed.authType !== currentAuthType ||
          !config.getContentGeneratorConfig()?.authType)
        ? { requireCachedCredentials: true }
        : undefined,
    );
    if (persistSelection) {
      persistSubscriptionModel(
        settings,
        config,
        `${parsed.authType}:${bareModelId}`,
        resolveScope(settings, scopeOverride),
      );
      persistSetting(
        settings,
        'security.auth.selectedType',
        parsed.authType,
        scopeOverride,
      );
      persistSetting(settings, 'model.name', bareModelId, scopeOverride);
      // `/model <id>` selects by id only, so clear any baseUrl disambiguator left
      // by a previous model-picker selection — otherwise next launch would
      // resolve to a different provider than this switch just chose. Use an
      // empty-string tombstone so the clear overrides a lower-scope value (an
      // undefined write is dropped from JSON and would not override on merge).
      persistSetting(settings, 'model.baseUrl', '', scopeOverride);
    }
    return bareModelId;
  }

  await switchPrimaryModel(config, settings, currentAuthType, parsed.modelId);
  if (persistSelection) {
    persistSubscriptionModel(
      settings,
      config,
      `${currentAuthType}:${parsed.modelId}`,
      resolveScope(settings, scopeOverride),
    );
    persistSetting(settings, 'model.name', parsed.modelId, scopeOverride);
    persistSetting(settings, 'model.baseUrl', '', scopeOverride);
  }
  return parsed.modelId;
}

function formatUnavailableModelMessage(
  kind:
    | 'Model'
    | 'Fast model'
    | 'Vision model'
    | 'Compaction model'
    | 'Image model',
  modelName: string,
  authType: AuthType,
  availableModels: AvailableModel[],
): string {
  const availableModelIds = Array.from(
    new Set(availableModels.map((model) => model.id)),
  );
  const availableModelsLine =
    availableModelIds.length === 0
      ? `No models are configured for auth type '${authType}'.`
      : `Available models for '${authType}': ${availableModelIds.join(', ')}.`;

  const hint =
    kind === 'Fast model'
      ? FAST_MODEL_CONFIGURATION_HINT
      : kind === 'Vision model'
        ? VISION_MODEL_CONFIGURATION_HINT
        : kind === 'Compaction model'
          ? COMPACTION_MODEL_CONFIGURATION_HINT
          : kind === 'Image model'
            ? IMAGE_MODEL_CONFIGURATION_HINT
            : MAIN_MODEL_CONFIGURATION_HINT;

  return (
    `${kind} '${modelName}' is not available for auth type '${authType}'.\n` +
    `${availableModelsLine}\n` +
    hint
  );
}

// Auxiliary model selectors share the same "not configured for any auth type"
// message shape, differing only in the label and configuration hint.
function formatUnavailableAuxModelMessage(
  label: 'Fast model' | 'Vision model' | 'Compaction model' | 'Image model',
  modelName: string,
  availableModels: AvailableModel[],
  hint: string,
): string {
  const availableModelIds = Array.from(
    new Set(availableModels.map((model) => model.id)),
  );
  const availableModelsLine =
    availableModelIds.length === 0
      ? 'No models are configured.'
      : `Configured models: ${availableModelIds.join(', ')}.`;

  return (
    `${label} '${modelName}' is not configured for any auth type.\n` +
    `${availableModelsLine}\n` +
    hint
  );
}

function formatUnavailableFastModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Fast model',
    modelName,
    availableModels,
    FAST_MODEL_CONFIGURATION_HINT,
  );
}

function formatUnavailableVisionModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Vision model',
    modelName,
    availableModels,
    VISION_MODEL_CONFIGURATION_HINT,
  );
}

function formatUnavailableCompactionModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Compaction model',
    modelName,
    availableModels,
    COMPACTION_MODEL_CONFIGURATION_HINT,
  );
}

function formatUnavailableImageModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  return formatUnavailableAuxModelMessage(
    'Image model',
    modelName,
    availableModels,
    IMAGE_MODEL_CONFIGURATION_HINT,
  );
}

function formatAmbiguousVisionModelMessage(
  modelName: string,
  matchingModels: AvailableModel[],
): string {
  const endpoints = matchingModels
    .map((model) => model.baseUrl ?? '(default endpoint)')
    .join(', ');
  const qualifiedSelectors = Array.from(
    new Set(
      matchingModels
        .map((model) =>
          model.authType ? `${model.authType}:${model.id}` : undefined,
        )
        .filter((selector): selector is string => selector !== undefined),
    ),
  );
  const scriptedHint =
    qualifiedSelectors.length > 1
      ? `\n${t(
          'For scripts, pass an auth-qualified selector such as {{selector}}.',
          {
            selector: qualifiedSelectors[0],
          },
        )}`
      : '';
  return (
    t("Vision model '{{modelName}}' matches multiple configured endpoints.", {
      modelName,
    }) +
    '\n' +
    t('Matching endpoints: {{endpoints}}.', { endpoints }) +
    '\n' +
    t(
      'Run /model --vision without an argument and choose the exact endpoint.',
    ) +
    scriptedHint
  );
}

// Shown when a user pins a model that isn't known to accept images. The pin is
// still honored, but the bridge will send images to it, so flag it. Reuses the
// same translated key the model dialog emits (ModelDialog.tsx) so both paths
// stay i18n-consistent.
function formatNonVisionModelWarning(modelName: string): string {
  return t(
    "⚠ '{{model}}' is not a known image-capable model; the vision bridge may fail on images.",
    { model: modelName },
  );
}

function formatUnavailableVoiceModelMessage(
  modelName: string,
  availableModels: AvailableModel[],
): string {
  const availableModelIds = Array.from(
    new Set(availableModels.map((model) => model.id)),
  );
  const availableModelsLine =
    availableModelIds.length === 0
      ? t('No models are configured.')
      : t('Configured models: {{models}}.', {
          models: availableModelIds.join(', '),
        });

  return (
    t("Voice model '{{modelName}}' is not configured.", { modelName }) +
    '\n' +
    `${availableModelsLine}\n` +
    t(
      'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.',
    )
  );
}

// Get an array of the available model IDs as strings, filtered by mode
function getAvailableModelIds(
  context: CommandContext,
  mode:
    | 'main'
    | 'fast'
    | 'voice'
    | 'vision'
    | 'compaction'
    | 'image'
    | 'video' = 'main',
) {
  const { services } = context;
  const { config } = services;
  if (!config) {
    return [];
  }
  if (mode === 'video')
    return listVideoGenerationModels(
      config.getModelProvidersConfig(),
      config.getProviderProtocolConfig(),
    )
      .filter((m) => isSubscriptionSceneModel(m, 'video', config))
      .map((m) => m.id);
  const models =
    mode === 'main'
      ? config.getAvailableModels()
      : config.getAllConfiguredModels();
  const availableModels = models.filter((m) => {
    if (
      !isSubscriptionSceneModel(m, mode === 'main' ? undefined : mode, config)
    )
      return false;
    if (mode === 'image')
      return isImageGenerationCapable(m) && !m.fastOnly && !m.voiceOnly;
    if (mode === 'vision') return !m.fastOnly && !m.voiceOnly && !m.imageOnly;
    if (mode === 'fast') return !m.voiceOnly && !m.imageOnly && !m.visionOnly;
    if (mode === 'voice') return !m.fastOnly && !m.imageOnly && !m.visionOnly;
    // 'main' and 'compaction' exclude all selector-only models.
    return !m.fastOnly && !m.voiceOnly && !m.imageOnly && !m.visionOnly;
  });
  return availableModels.map((model) => model.id);
}

export const modelCommand: SlashCommand = {
  name: 'model',
  completionPriority: 100,
  get description() {
    return t(
      'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --video for the video generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).',
    );
  },
  argumentHint:
    '[--fast|--voice|--vision [--timeout <seconds>]|--compaction|--image|--video] [--project|--global] [<model-id>] | <model-id> <prompt>',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  completion: async (context, partialArg) => {
    if (partialArg) {
      const flagCompletions = [
        {
          value: '--fast',
          description: t(
            'Set a lighter model for prompt suggestions and speculative execution',
          ),
        },
        {
          value: '--voice',
          description: t('Set the model for voice transcription'),
        },
        {
          value: '--vision',
          description: t(
            'Set the image-capable model used to transcribe images for a text-only main model',
          ),
        },
        {
          value: '--timeout',
          description: t(
            'Set the vision bridge timeout in seconds (use with --vision)',
          ),
        },
        {
          value: '--compaction',
          description: t(
            'Set the model used for chat compression (auto-compaction)',
          ),
        },
        {
          value: '--video',
          description: t('Set the model used to generate videos'),
        },
        {
          value: '--image',
          description: t('Set the model used to generate images'),
        },
        {
          value: '--project',
          description: t(
            'Persist the model selection to the project settings (workspace scope)',
          ),
        },
        {
          value: '--global',
          description: t(
            'Persist the model selection to the user settings (global scope)',
          ),
        },
      ].filter((item) => item.value.startsWith(partialArg));
      if (flagCompletions.length > 0) {
        return flagCompletions;
      }
      const trimmed = partialArg.trim();
      if (trimmed) {
        let mode:
          | 'main'
          | 'fast'
          | 'voice'
          | 'vision'
          | 'compaction'
          | 'image'
          | 'video' = 'main';
        // Strip all known flags to isolate the model prefix for completion
        const modelPrefix = trimmed
          .replace(/(?:^|\s)--fast(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--voice(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--vision(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--compaction(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--(?:image|video)(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--project(?:\s|$)/, ' ')
          .replace(/(?:^|\s)--global(?:\s|$)/, ' ')
          .replace(VISION_TIMEOUT_FLAG_PATTERN, ' ')
          .trim();
        if (/(?:^|\s)--fast(?:\s|$)/.test(trimmed)) mode = 'fast';
        else if (/(?:^|\s)--voice(?:\s|$)/.test(trimmed)) mode = 'voice';
        else if (/(?:^|\s)--vision(?:\s|$)/.test(trimmed)) mode = 'vision';
        else if (/(?:^|\s)--compaction(?:\s|$)/.test(trimmed))
          mode = 'compaction';
        else if (/(?:^|\s)--image(?:\s|$)/.test(trimmed)) mode = 'image';
        else if (/(?:^|\s)--video(?:\s|$)/.test(trimmed)) mode = 'video';
        return getAvailableModelIds(context, mode).filter((id) =>
          id.startsWith(modelPrefix),
        );
      }
      return null;
    } else {
      return null;
    }
  },
  action: async (
    context: CommandContext,
    actionArgs: string,
  ): Promise<
    OpenDialogActionReturn | MessageActionReturn | SubmitPromptActionReturn
  > => {
    const { services } = context;
    const { config, settings } = services;

    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Configuration not available.'),
      };
    }

    // Parse --project / --global scope flags first, then process the rest
    const rawArgs = context.invocation?.args?.trim() || actionArgs.trim();
    const {
      scopeOverride,
      remaining: scopedArgs,
      hasProject,
      hasGlobal,
    } = parseScopeFlags(rawArgs);
    const { args, timeoutFlag } = extractVisionTimeoutFlag(scopedArgs);
    // Reject mutually exclusive scope flags
    if (hasProject && hasGlobal) {
      return {
        type: 'message',
        messageType: 'error',
        content: t(
          'Cannot use both --project and --global. Choose one scope flag.',
        ),
      };
    }
    const auxiliarySelection =
      /(?:^|\s)--(?:fast|voice|vision|compaction|image|video)(?:\s|$)/.test(
        rawArgs,
      );
    if (
      (hasProject &&
        context.executionPolicy?.allowWorkspaceSettingsWrite === false) ||
      (context.executionPolicy?.persistModelSelection === false &&
        (hasProject || hasGlobal || auxiliarySelection))
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('This model selection is not available in this session.'),
      };
    }
    // Reject --project when workspace is untrusted — workspace settings are
    // ignored on merge, so the save would silently not take effect.
    if (
      scopeOverride === SettingScope.Workspace &&
      settings &&
      !settings.isTrusted
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Workspace is untrusted; run /trust first or use --global.'),
      };
    }
    const scopeSuffix =
      scopeOverride === SettingScope.Workspace
        ? t(' (this project)')
        : scopeOverride === SettingScope.User
          ? t(' (global)')
          : '';
    const videoSelection = args === '--video' || args.startsWith('--video ');
    const videoName = videoSelection ? args.slice('--video'.length).trim() : '';
    const customVideo =
      videoName &&
      Object.values(AuthType).some(
        (type) =>
          type !== AuthType.QWEN_SUBSCRIPTION &&
          videoName.startsWith(type + ':'),
      );
    if (
      !isPickerOnlyModelInvocation(args) &&
      auxiliarySelection &&
      !customVideo
    ) {
      const warning = await refreshSubscriptionCatalog(
        config,
        true,
        context.abortSignal,
      );
      if (warning)
        context.ui.addItem(
          { type: MessageType.WARNING, text: warning },
          Date.now(),
        );
    }
    // Selector flags never take an inline prompt, so a leftover --timeout is a
    // misplaced flag rather than prompt text.
    if (args.startsWith('--') && VISION_TIMEOUT_FLAG_PATTERN.test(args)) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('--timeout can only be used with --vision.'),
      };
    }
    if (videoSelection) {
      if (!videoName) {
        if (context.executionMode === 'interactive')
          return {
            type: 'dialog',
            dialog: 'video-model',
            ...persistScopeSpread(scopeOverride),
          };
        const current = settings?.merged.videoModel;
        return {
          type: 'message',
          messageType: 'info',
          content:
            t('Video Model') +
            ': ' +
            (current
              ? formatAuxModelSelectorForDisplay(current)
              : t('not set')),
        };
      }
      const route = findVideoGenerationModel(
        config.getModelProvidersConfig(),
        videoName,
        config.getProviderProtocolConfig(),
      );
      if (
        !route ||
        !settings ||
        (route.authType === AuthType.QWEN_SUBSCRIPTION &&
          !config.getSubscriptionModelIds('video').includes(route.id))
      ) {
        return {
          type: 'message',
          messageType: 'error',
          content: videoName.startsWith(AuthType.QWEN_SUBSCRIPTION + ':')
            ? t('Selected video model is unavailable.')
            : t(
                'Choose a unique video route with /model --video. Set videoOnly, videoProtocol, an HTTPS baseUrl and envKey in modelProviders.',
              ),
        };
      }
      const value = encodeGenerationModelSelector(
        buildModelSelectionKey(route.authType, route.id, route.baseUrl),
      );
      await applyGenerationModel(
        settings,
        config,
        resolveScope(settings, scopeOverride),
        'videoModel',
        value,
      );
      return {
        type: 'message',
        messageType: 'info',
        content: t('Video Model') + ': ' + videoName + scopeSuffix,
      };
    }
    const isVoiceModelCommand =
      args === '--voice' || args.startsWith('--voice ');
    if (isVoiceModelCommand) {
      const modelName = args.replace('--voice', '').trim();
      if (!modelName) {
        if (context.executionMode !== 'interactive') {
          const voiceModel =
            context.services.settings?.merged?.voiceModel?.trim() ||
            t('not set');
          return {
            type: 'message',
            messageType: 'info',
            content: t(
              'Current voice model: {{voiceModel}}\nUse "/model --voice <model-id>" to set voice model.',
              { voiceModel: formatAuxModelSelectorForDisplay(voiceModel) },
            ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'voice-model',
          ...persistScopeSpread(scopeOverride),
        };
      }

      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const availableModels = config
        .getAllConfiguredModels()
        .filter(
          (m) =>
            isSubscriptionSceneModel(m, 'voice', config) &&
            !m.fastOnly &&
            !m.imageOnly &&
            !m.visionOnly,
        );
      const matches = findVoiceModels(availableModels, modelName);
      if (matches.length === 0) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableVoiceModelMessage(
            modelName,
            availableModels,
          ),
        };
      }
      if (matches.length > 1) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "Voice model '{{modelName}}' is ambiguous. Configure a unique model id before using /model --voice.",
            { modelName },
          ),
        };
      }
      if (!isSelectableVoiceModel(matches[0]!)) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnsupportedVoiceModelMessage(modelName),
        };
      }

      const voiceSelector = getVoiceModelSelector(matches[0]!);
      const scope = resolveScope(settings, scopeOverride);
      const endpoint = matches[0]!.baseUrl;
      const persistedSelector =
        scope === SettingScope.Workspace &&
        endpoint &&
        publicProviderBaseUrl(endpoint) !== endpoint
          ? voiceSelector.split('\0')[0]!
          : voiceSelector;
      persistSubscriptionModel(
        settings,
        config,
        persistedSelector,
        resolveScope(settings, scopeOverride),
      );
      settings.setValue(scope, 'voiceModel', persistedSelector);
      return {
        type: 'message',
        messageType: 'info',
        content:
          t('Voice Model') +
          ': ' +
          formatAuxModelSelectorForDisplay(persistedSelector) +
          scopeSuffix +
          (persistedSelector === voiceSelector
            ? ''
            : t(' (endpoint not saved: project settings are shared)')),
      };
    }

    const isFastModelCommand = args === '--fast' || args.startsWith('--fast ');
    if (isFastModelCommand) {
      const modelName = args.replace('--fast', '').trim();
      if (!modelName) {
        // Open model dialog in fast-model mode (interactive) or return current fast model (non-interactive)
        if (context.executionMode !== 'interactive') {
          // The picker persists `authType:id\0<baseUrl>`; report the selector.
          // A hand-edited settings.json can hold a non-string value (the
          // workspace-models routes test that shape) — report "not set"
          // instead of throwing on `.split`.
          const rawFastModel = context.services.settings?.merged?.fastModel;
          const fastModel =
            (typeof rawFastModel === 'string'
              ? rawFastModel.trim().split('\0', 1)[0]
              : '') || 'not set';
          return {
            type: 'message',
            messageType: 'info',
            content: `Current fast model: ${fastModel}\nUse "/model --fast <model-id>" to set fast model.`,
          };
        }
        return {
          type: 'dialog',
          dialog: 'fast-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      // Set fast model
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const contentGeneratorConfig = config.getContentGeneratorConfig();
      const authType = contentGeneratorConfig?.authType;
      if (!authType) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Authentication type not available.'),
        };
      }

      const fastModelSelector =
        modelName.startsWith(ACP_ROUTE_ID_PREFIX) ||
        parseAcpModelOption(modelName).authType
          ? resolveAcpFastModelSelector(
              modelName,
              config.getAllConfiguredModels(),
            )
          : modelName;
      const selector = (() => {
        try {
          return fastModelSelector
            ? resolveModelId(fastModelSelector)
            : undefined;
        } catch {
          return undefined;
        }
      })();
      if (!selector || !fastModelSelector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableFastModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter(
        (m) =>
          isSubscriptionSceneModel(m, 'fast', config) &&
          !m.voiceOnly &&
          !m.imageOnly &&
          !m.visionOnly,
      );
      if (!availableModels.some((model) => model.id === selector.modelId)) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Fast model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableFastModelMessage(modelName, availableModels),
        };
      }

      const fastModelToPersist = preservedAuxModelSetting(
        settings.merged?.fastModel,
        fastModelSelector,
        selector,
      );
      persistSubscriptionModel(
        settings,
        config,
        resolveModelId(fastModelToPersist)?.authType
          ? fastModelToPersist
          : `${authType}:${fastModelToPersist}`,
        resolveScope(settings, scopeOverride),
      );
      persistSetting(settings, 'fastModel', fastModelToPersist, scopeOverride);
      // Sync the runtime Config so forked agents pick up the change immediately
      // without requiring a restart.
      config.setFastModel(fastModelToPersist);
      return {
        type: 'message',
        messageType: 'info',
        content: t('Fast Model') + ': ' + modelName + scopeSuffix,
      };
    }

    if (isVisionArgs(args)) {
      const modelName = args.replace('--vision', '').trim();
      const timeoutMs = timeoutFlag
        ? parseVisionTimeoutMs(timeoutFlag[1])
        : undefined;
      if (timeoutFlag && timeoutMs === undefined) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            'Invalid --timeout value "{{value}}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.',
            { value: timeoutFlag[1] ?? '' },
          ),
        };
      }
      const persistTimeout = (
        settings: LoadedSettings,
        timeoutMs: number,
        visionModel?: string,
      ): string => {
        settings.setTopLevelValues(resolveScope(settings, scopeOverride), {
          ...(visionModel === undefined ? {} : { visionModel }),
          visionBridgeTimeoutMs: timeoutMs,
        });
        const effectiveTimeoutMs = settings.merged.visionBridgeTimeoutMs;
        config.setVisionBridgeTimeoutMs(effectiveTimeoutMs);
        const timeout = formatVisionTimeout(timeoutMs);
        if (effectiveTimeoutMs === timeoutMs) {
          return (
            t('Vision bridge timeout: {{timeout}}', { timeout }) + scopeSuffix
          );
        }
        return t(
          'Saved vision bridge timeout {{timeout}}{{scope}}. A higher-priority setting keeps the effective timeout at {{effectiveTimeout}}.',
          {
            timeout,
            scope: scopeSuffix,
            effectiveTimeout: formatVisionTimeout(
              config.getVisionBridgeTimeoutMs() ?? VISION_BRIDGE_TIMEOUT_MS,
            ),
          },
        );
      };
      if (!modelName && timeoutMs !== undefined) {
        if (!settings) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Settings service not available.'),
          };
        }
        return {
          type: 'message',
          messageType: 'info',
          content: persistTimeout(settings, timeoutMs),
        };
      }
      if (!modelName) {
        // Open the model picker in vision mode (interactive) or print the
        // current vision model (non-interactive).
        if (context.executionMode !== 'interactive') {
          const visionModel =
            context.services.settings?.merged?.visionModel?.trim();
          const currentTimeoutMs = config.getVisionBridgeTimeoutMs();
          return {
            type: 'message',
            messageType: 'info',
            content:
              t(
                'Current vision model: {{visionModel}}\nUse "/model --vision <model-id>" to set the vision bridge model.',
                {
                  visionModel: visionModel
                    ? formatAuxModelSelectorForDisplay(visionModel)
                    : t('not set'),
                },
              ) +
              '\n' +
              t(
                'Vision bridge timeout: {{timeout}}\nUse "/model --vision --timeout <seconds>" to change it.',
                {
                  timeout:
                    currentTimeoutMs === undefined
                      ? t('{{timeout}} (default)', {
                          timeout: formatVisionTimeout(
                            VISION_BRIDGE_TIMEOUT_MS,
                          ),
                        })
                      : formatVisionTimeout(currentTimeoutMs),
                },
              ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'vision-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const selector = (() => {
        try {
          return resolveModelId(modelName);
        } catch {
          return undefined;
        }
      })();
      if (!selector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableVisionModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter(
        (m) =>
          isSubscriptionSceneModel(m, 'vision', config) &&
          !m.fastOnly &&
          !m.voiceOnly &&
          !m.imageOnly,
      );
      const matchingModels = availableModels.filter(
        (model) => model.id === selector.modelId,
      );
      if (matchingModels.length > 1) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatAmbiguousVisionModelMessage(modelName, matchingModels),
        };
      }
      const matched = matchingModels[0];
      if (!matched) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Vision model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableVisionModelMessage(modelName, availableModels),
        };
      }

      // Pinning the primary itself is a no-op at runtime (the bridge guard skips
      // it and falls back to auto-select), so reject it at set time instead of
      // persisting a dead pin and reporting success.
      if (config.isCurrentPrimaryModel(matched)) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "'{{model}}' is the current primary model and cannot be used as the vision bridge. Choose a different image-capable model.",
            { model: modelName },
          ),
        };
      }

      const qualifiedModelName = `${
        selector.authType ?? matched.authType
      }:${selector.modelId}`;
      const visionModel = matched.baseUrl
        ? `${qualifiedModelName}\0${matched.baseUrl}`
        : qualifiedModelName;
      persistSubscriptionModel(
        settings,
        config,
        visionModel,
        resolveScope(settings, scopeOverride),
      );
      let timeoutLine: string | undefined;
      if (timeoutMs === undefined) {
        persistSetting(settings, 'visionModel', visionModel, scopeOverride);
      } else {
        timeoutLine = persistTimeout(settings, timeoutMs, visionModel);
      }
      // Sync runtime Config so the vision bridge picks it up without a restart.
      config.setVisionModel(visionModel);
      // The pin is honored even if the model isn't image-capable (the user may
      // know better than our metadata), but warn — the bridge sends images to it.
      const visionWarning = isImageCapable(matched)
        ? ''
        : `\n${formatNonVisionModelWarning(modelName)}`;
      return {
        type: 'message',
        messageType: 'info',
        content:
          t('Vision Model') +
          ': ' +
          modelName +
          (timeoutLine === undefined ? scopeSuffix : `\n${timeoutLine}`) +
          visionWarning,
      };
    }

    const isCompactionModelCommand =
      args === '--compaction' || args.startsWith('--compaction ');
    if (isCompactionModelCommand) {
      const modelName = args.replace('--compaction', '').trim();
      if (!modelName || modelName === 'clear') {
        if (modelName === 'clear') {
          if (!settings) {
            return {
              type: 'message',
              messageType: 'error',
              content: t('Settings service not available.'),
            };
          }
          persistSetting(settings, 'compactionModel', undefined, scopeOverride);
          const nextRawCompactionModel = settings.merged?.compactionModel;
          config.setCompactionModel(
            typeof nextRawCompactionModel === 'string' &&
              nextRawCompactionModel.trim()
              ? nextRawCompactionModel
              : undefined,
          );
          return {
            type: 'message',
            messageType: 'info',
            content: t('Compaction model override cleared') + scopeSuffix,
          };
        }
        if (context.executionMode !== 'interactive') {
          // The picker persists `authType:id\0<baseUrl>`; report the selector.
          // A hand-edited settings.json can hold a non-string value — report
          // "not set" instead of throwing on `.trim`.
          const rawCompactionModel =
            context.services.settings?.merged?.compactionModel;
          const compactionModel =
            (typeof rawCompactionModel === 'string'
              ? rawCompactionModel.trim().split('\0', 1)[0]
              : '') || t('not set (falls back to the main model)');
          return {
            type: 'message',
            messageType: 'info',
            content: t(
              'Current compaction model: {{compactionModel}}\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.',
              { compactionModel },
            ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'compaction-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const compactionModelSelector =
        modelName.startsWith(ACP_ROUTE_ID_PREFIX) ||
        parseAcpModelOption(modelName).authType
          ? resolveAcpFastModelSelector(
              modelName,
              config.getAllConfiguredModels(),
            )
          : modelName;
      const selector = (() => {
        try {
          return compactionModelSelector
            ? resolveModelId(compactionModelSelector)
            : undefined;
        } catch {
          return undefined;
        }
      })();
      if (!selector || !compactionModelSelector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableCompactionModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter(
        (m) =>
          isSubscriptionSceneModel(m, 'compaction', config) &&
          !m.fastOnly &&
          !m.voiceOnly &&
          !m.imageOnly &&
          !m.visionOnly,
      );
      if (!availableModels.some((model) => model.id === selector.modelId)) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Compaction model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableCompactionModelMessage(
                modelName,
                availableModels,
              ),
        };
      }

      const compactionModelToPersist = preservedAuxModelSetting(
        settings.merged?.compactionModel,
        compactionModelSelector,
        selector,
      );
      const compactionAuthType = config.getContentGeneratorConfig()?.authType;
      persistSubscriptionModel(
        settings,
        config,
        !resolveModelId(compactionModelToPersist)?.authType &&
          compactionAuthType
          ? `${compactionAuthType}:${compactionModelToPersist}`
          : compactionModelToPersist,
        resolveScope(settings, scopeOverride),
      );
      persistSetting(
        settings,
        'compactionModel',
        compactionModelToPersist,
        scopeOverride,
      );
      // Sync runtime Config so the compression service picks it up immediately.
      config.setCompactionModel(compactionModelToPersist);
      return {
        type: 'message',
        messageType: 'info',
        content: t('Compaction Model') + ': ' + modelName + scopeSuffix,
      };
    }

    const isImageModelCommand =
      args === '--image' || args.startsWith('--image ');
    if (isImageModelCommand) {
      const modelName = args.replace('--image', '').trim();
      if (!modelName) {
        if (context.executionMode !== 'interactive') {
          const imageModel =
            context.services.settings?.merged?.imageModel?.trim();
          return {
            type: 'message',
            messageType: 'info',
            content: t(
              'Current image model: {{imageModel}}\nUse "/model --image <model-id>" to set the image generation model.',
              {
                imageModel: imageModel
                  ? formatAuxModelSelectorForDisplay(imageModel)
                  : t('not set'),
              },
            ),
          };
        }
        return {
          type: 'dialog',
          dialog: 'image-model',
          ...persistScopeSpread(scopeOverride),
        };
      }
      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }

      const selector = (() => {
        try {
          return resolveModelId(modelName);
        } catch {
          return undefined;
        }
      })();
      if (!selector) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableImageModelMessage(modelName, []),
        };
      }

      const availableModels = (
        selector.authType
          ? config.getAvailableModelsForAuthType(selector.authType)
          : config.getAllConfiguredModels()
      ).filter(
        (model) =>
          isSubscriptionSceneModel(model, 'image', config) &&
          isImageGenerationCapable(model) &&
          !model.fastOnly &&
          !model.voiceOnly,
      );
      const matchingModels = availableModels.filter(
        (model) => model.id === selector.modelId,
      );
      if (matchingModels.length > 1) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "Image model '{{modelName}}' matches multiple configured endpoints. Run /model --image without an argument and choose the exact endpoint.",
            { modelName },
          ),
        };
      }
      const matched = matchingModels[0];
      if (!matched) {
        return {
          type: 'message',
          messageType: 'error',
          content: selector.authType
            ? formatUnavailableModelMessage(
                'Image model',
                selector.modelId,
                selector.authType,
                availableModels,
              )
            : formatUnavailableImageModelMessage(modelName, availableModels),
        };
      }

      const imageModel = encodeGenerationModelSelector(
        buildModelSelectionKey(
          selector.authType ?? matched.authType,
          selector.modelId,
          matched.baseUrl,
        ),
      );
      if (!config.resolveImageGenerationModel(imageModel)) {
        return {
          type: 'message',
          messageType: 'error',
          content: t(
            "Image model '{{modelName}}' must declare a valid HTTPS baseUrl and credential environment variable.",
            { modelName },
          ),
        };
      }

      await applyGenerationModel(
        settings,
        config,
        resolveScope(settings, scopeOverride),
        'imageModel',
        imageModel,
      );
      return {
        type: 'message',
        messageType: 'info',
        content: t('Image Model') + ': ' + modelName + scopeSuffix,
      };
    }

    // `/model <id>` switches the session model; `/model <id> <prompt>` runs the
    // prompt on <id> for this turn only (inline one-shot override) without
    // changing or persisting the session model.
    const trimmedArgs = args.trim();
    const firstSpace = trimmedArgs.search(/\s/);
    const modelName =
      firstSpace === -1 ? trimmedArgs : trimmedArgs.slice(0, firstSpace);
    const inlinePrompt =
      firstSpace === -1 ? '' : trimmedArgs.slice(firstSpace + 1).trim();
    const parsed = parseAcpModelOption(modelName);
    const runtimeSnapshot = parsed.modelId.startsWith(RUNTIME_SNAPSHOT_PREFIX)
      ? config.getModelsConfig().getRuntimeModelSnapshot(parsed.modelId)
      : undefined;
    if (runtimeSnapshot) parsed.authType = runtimeSnapshot.authType;
    const contentGeneratorConfig = config.getContentGeneratorConfig();
    const authType =
      contentGeneratorConfig?.authType ??
      (settings.merged.security?.auth?.selectedType ===
      AuthType.QWEN_SUBSCRIPTION
        ? AuthType.QWEN_SUBSCRIPTION
        : parsed.authType);
    if (!authType && !trimmedArgs && context.executionMode === 'interactive') {
      return {
        type: 'dialog',
        dialog: 'model',
        ...persistScopeSpread(scopeOverride),
      };
    }
    const requestedAuthType = parsed.authType ?? authType;
    const policyError =
      modelName && modelAuthPolicyError(settings, requestedAuthType);
    if (policyError) {
      return { type: 'message', messageType: 'error', content: policyError };
    }
    if (modelName && requestedAuthType === AuthType.QWEN_SUBSCRIPTION) {
      context.ui.addItem(
        { type: MessageType.INFO, text: t('Loading models from provider…') },
        Date.now(),
      );
      try {
        const result = await config.refreshSubscriptionModels(
          context.abortSignal,
        );
        if (result.cached)
          context.ui.addItem(
            { type: MessageType.WARNING, text: SUBSCRIPTION_MODELS_CACHED },
            Date.now(),
          );
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content:
            error instanceof SubscriptionOAuthError
              ? subscriptionErrorMessage(error)
              : SUBSCRIPTION_MODELS_UNAVAILABLE,
        };
      }
    } else if (modelName) {
      const warning = await refreshSubscriptionCatalog(
        config,
        false,
        context.abortSignal,
      );
      if (warning)
        context.ui.addItem(
          { type: MessageType.WARNING, text: warning },
          Date.now(),
        );
    }
    if (
      !contentGeneratorConfig &&
      authType !== AuthType.QWEN_SUBSCRIPTION &&
      !parsed.authType
    ) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Content generator configuration not available.'),
      };
    }

    if (!authType) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Authentication type not available.'),
      };
    }

    if (modelName) {
      const targetAuthType = parsed.authType ?? authType;
      const availableModels = config
        .getAvailableModelsForAuthType(targetAuthType)
        .filter(
          (m) =>
            isSubscriptionSceneModel(m, undefined, config) &&
            !m.fastOnly &&
            !m.voiceOnly &&
            !m.imageOnly,
        );
      // An inactive runtime model is not listed, but it can still be selected.
      if (
        !runtimeSnapshot &&
        !availableModels.some((model) => model.id === parsed.modelId)
      ) {
        return {
          type: 'message',
          messageType: 'error',
          content: formatUnavailableModelMessage(
            'Model',
            parsed.modelId,
            targetAuthType,
            availableModels,
          ),
        };
      }

      if (inlinePrompt) {
        // ACP hosts send the prompt on the session model via a separate
        // pipeline that doesn't thread a per-turn override, so the inline form
        // would silently run on the default model. Reject it there rather than
        // mislead; the two-step `/model <id>` flow still works in ACP.
        if (context.executionMode === 'acp') {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              "Inline one-shot override isn't supported in this mode — run '/model {{model}}' first, then send your prompt.",
              { model: modelName },
            ),
          };
        }
        // Scope flags are silently consumed by parseScopeFlags but the inline
        // prompt path doesn't persist the model. Reject the combination to avoid
        // surprising the user with a "(this project)" confirmation that never
        // took effect.
        if (scopeOverride) {
          const scopeFlag = hasProject
            ? '--project'
            : hasGlobal
              ? '--global'
              : '';
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              "Cannot combine {{flag}} with an inline prompt. Run '/model {{flag}} {{model}}' first, then send your prompt.",
              { flag: scopeFlag },
            ),
          };
        }
        // The per-turn override reuses the active provider's endpoint and
        // credentials and only swaps the model id; it cannot rebuild
        // baseUrl/envKey for a different provider. So the target must resolve to
        // the SAME provider identity, not merely the same auth type — otherwise
        // a same-id model owned by a different (e.g. OpenAI-compatible) provider
        // would be sent to the active endpoint/account. Reject an explicit
        // different auth type outright (the `(authType)` suffix), then require
        // the provider identity (baseUrl + envKey) to match the active content
        // generator via the shared check that consumers also enforce. Mismatches
        // are pointed at the two-step `/model <id>` flow, which does switch
        // providers.
        const sameAuthType = targetAuthType === authType;
        if (
          !sameAuthType ||
          !isInlineModelOverrideAllowed(config, parsed.modelId)
        ) {
          return {
            type: 'message',
            messageType: 'error',
            content: t(
              "Inline one-shot override can't switch providers. '{{model}}' belongs to a different provider — run '/model {{model}}' first, then send your prompt.",
              { model: modelName },
            ),
          };
        }
        return {
          type: 'submit_prompt',
          content: inlinePrompt,
          modelOverride: parsed.modelId,
        };
      }

      if (!settings) {
        return {
          type: 'message',
          messageType: 'error',
          content: t('Settings service not available.'),
        };
      }
      const effectiveModelName = await switchMainModel(
        config,
        settings,
        authType,
        parsed,
        scopeOverride,
        context.executionPolicy?.persistModelSelection !== false,
      );
      if (context.executionMode === 'acp') {
        if (context.session.recordModelChange) {
          await context.session.recordModelChange();
        } else {
          await recordDaemonSessionModelFromConfig(config);
        }
      }
      return {
        type: 'message',
        messageType: 'info',
        content: t('Model') + ': ' + effectiveModelName + scopeSuffix,
      };
    }

    // Non-interactive/ACP: set model if an arg was provided, otherwise show current model
    if (context.executionMode !== 'interactive') {
      // /model with no args — show current model
      const currentModel = config.getModel() ?? 'unknown';
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Current model: {{model}}\nUse "/model <model-id>" to switch models, "/model --fast <model-id>" to set the fast model, "/model --project <model-id>" to persist to project settings, or "/model --global <model-id>" to persist to user settings.',
          { model: currentModel },
        ),
      };
    }

    return {
      type: 'dialog',
      dialog: 'model',
      ...persistScopeSpread(scopeOverride),
    };
  },
};
