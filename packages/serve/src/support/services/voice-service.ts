/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { ModelRegistry } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import type { SubscriptionSceneCatalog } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { modelChannelKey } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import {
  getSubscriptionModelConfig,
  buildSubscriptionModelProviders,
} from '../config/subscription-model-persistence.js';
import { getPersistScopeForModelSelection } from '@qwen-code/settings/config/modelProvidersScope.js';
import { publicProviderBaseUrl } from '../utils/acpModelUtils.js';
import {
  SettingScope,
  readModelPolicyOptions,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  isSelectableVoiceModel,
  assertVoiceModelSignedIn,
  findVoiceModels,
  getVoiceModelSelector,
  resolveVoiceModelTransport,
  type VoiceTransport,
} from './voice-model.js';
import {
  readVoiceLanguage,
  readVoiceMode,
  readVoiceModel,
  getVoiceSettingsScope,
  isVoiceEnabled,
  type VoiceMode,
} from './voice-settings.js';
import {
  resolveVoiceStreamConfig,
  resolveVoiceTranscriptionConfig,
  transcribeVoiceAudio,
  type RecordedVoiceAudio,
  type VoiceModelSource,
} from './voice-transcriber.js';
import {
  formatAuxModelSelectorForDisplay,
  publicAuxModelSelectorValue,
} from '../utils/aux-model-selector.js';

const debugLogger = createDebugLogger('VOICE_SERVICE');

export const EMPTY_WORKSPACE_VOICE_UPDATE_ERROR =
  'At least one of `enabled`, `mode`, `language`, or `voiceModel` must be provided';

export interface WorkspaceVoiceModelDescriptor {
  name?: string;
  baseUrl?: string;
  contextWindow?: number;
  id: string;
  authType?: string;
  channelKey?: string;
  transport: Exclude<VoiceTransport, 'unsupported'>;
}

export interface WorkspaceVoiceStatus {
  v: 1;
  workspaceCwd: string;
  enabled: boolean;
  mode: 'hold' | 'tap';
  language: string;
  voiceModel: string | null;
  availableVoiceModels: WorkspaceVoiceModelDescriptor[];
}

export interface WorkspaceVoiceTranscriptionInput extends RecordedVoiceAudio {
  voiceModel: string;
  settings: LoadedSettings;
  workspaceCwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  abortSignal?: AbortSignal;
  modelSource?: VoiceModelSource;
}

export interface WorkspaceVoiceTranscriptionResult {
  text: string;
  model: string;
  transport: Exclude<VoiceTransport, 'unsupported'>;
}

export interface WorkspaceVoiceStateUpdate {
  enabled?: boolean;
  mode?: VoiceMode;
  language?: string;
  voiceModel?: string;
}

export type WorkspaceVoiceSettingsWireScope = 'user' | 'workspace';

export interface WorkspaceVoiceSettingsWrite {
  scope: SettingScope;
  key: string;
  value: unknown;
}

export class WorkspaceVoiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceVoiceError';
    this.status = status;
    this.code = code;
  }
}

export function voiceSettingsScopeToWire(
  scope: SettingScope,
): WorkspaceVoiceSettingsWireScope {
  return scope === SettingScope.Workspace ? 'workspace' : 'user';
}

function readOwnNestedProperty(
  root: unknown,
  key: string,
): { present: boolean; value: unknown } {
  let current: unknown = root;
  for (const segment of key.split('.')) {
    if (
      !current ||
      typeof current !== 'object' ||
      Array.isArray(current) ||
      !Object.hasOwn(current, segment)
    ) {
      return { present: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { present: true, value: current };
}

function isSamePersistedValue(current: unknown, next: unknown): boolean {
  if (isDeepStrictEqual(current, next)) return true;
  if (
    current &&
    next &&
    typeof current === 'object' &&
    typeof next === 'object'
  ) {
    return isDeepStrictEqual(
      JSON.parse(JSON.stringify(current)),
      JSON.parse(JSON.stringify(next)),
    );
  }
  return false;
}

function isWriteUnchangedInTargetScope(
  settings: LoadedSettings,
  write: WorkspaceVoiceSettingsWrite,
): boolean {
  const scopeFile = settings.forScope(write.scope);
  const existing = readOwnNestedProperty(scopeFile.originalSettings, write.key);
  return existing.present && isSamePersistedValue(existing.value, write.value);
}

export function buildWorkspaceVoiceSettingsWrites(
  settings: LoadedSettings,
  update: WorkspaceVoiceStateUpdate,
  opts: {
    workspaceTrusted?: boolean;
    scopeOverride?: SettingScope;
    modelSource?: VoiceModelSource;
    skipUnchanged?: boolean;
  } = {},
): WorkspaceVoiceSettingsWrite[] {
  const voiceSettingsScope =
    opts.scopeOverride ??
    getVoiceSettingsScope(settings, opts.workspaceTrusted);
  const writes: WorkspaceVoiceSettingsWrite[] = [];
  if (update.voiceModel !== undefined) {
    const scope =
      opts.scopeOverride ?? getPersistScopeForModelSelection(settings);
    const source = opts.modelSource ?? createVoiceModelSource(settings);
    const matches = findVoiceModels(
      source.getAllConfiguredModels(),
      update.voiceModel,
    );
    const selected =
      matches.length === 1 ? getSubscriptionModelConfig(matches[0]) : undefined;
    if (selected) {
      writes.push({
        scope,
        key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
        value: buildSubscriptionModelProviders(settings, selected, scope),
      });
    }
    writes.push({
      scope,
      key: 'voiceModel',
      value: update.voiceModel,
    });
  }
  if (update.mode !== undefined) {
    writes.push({
      scope: voiceSettingsScope,
      key: 'general.voice.mode',
      value: update.mode,
    });
  }
  if (update.language !== undefined) {
    writes.push({
      scope: voiceSettingsScope,
      key: 'general.voice.language',
      value: update.language,
    });
  }
  if (update.enabled !== undefined) {
    writes.push({
      scope: voiceSettingsScope,
      key: 'general.voice.enabled',
      value: update.enabled,
    });
  }
  if (!opts.skipUnchanged) {
    return writes;
  }
  return writes.filter(
    (write) => !isWriteUnchangedInTargetScope(settings, write),
  );
}

export function createVoiceModelSource(
  settings: LoadedSettings,
  scenes?: SubscriptionSceneCatalog,
  onlyDiscovered = false,
): VoiceModelSource {
  // Managed model policy (issue #12805): voice models resolve through
  // the same registry, so the same policy governs them — the allowlist
  // with its workspace-only exemption and the operator builtins disable.
  const modelPolicy = readModelPolicyOptions(settings);
  let cachedModels:
    | ReturnType<VoiceModelSource['getAllConfiguredModels']>
    | undefined;
  return {
    getAllConfiguredModels: () => {
      if (cachedModels !== undefined) return cachedModels;
      const registry = new ModelRegistry(
        settings.merged.modelProviders,
        settings.merged.providerProtocol,
        modelPolicy.allowedModelBaseUrls,
        modelPolicy.qwenOAuthBuiltinsDisabled,
        modelPolicy.allowedBaseUrlsWorkspaceOnly,
      );
      if (scenes !== undefined) registry.setSubscriptionScenes(scenes);
      const ids = new Set(scenes?.voice?.map(({ id }) => id));
      cachedModels = Object.values(AuthType).flatMap((authType) =>
        registry
          .getModelsForAuthType(authType)
          .filter(
            (model) =>
              !onlyDiscovered ||
              authType !== AuthType.QWEN_SUBSCRIPTION ||
              scenes === undefined ||
              ids.has(model.id),
          ),
      );
      return cachedModels;
    },
  };
}

export function listAvailableVoiceModels(
  settings: LoadedSettings,
  modelSource: VoiceModelSource = createVoiceModelSource(settings),
): WorkspaceVoiceModelDescriptor[] {
  const models = modelSource.getAllConfiguredModels();
  const idCounts = new Map<string, number>();
  for (const model of models) {
    idCounts.set(model.id, (idCounts.get(model.id) ?? 0) + 1);
  }
  return models
    .filter(isSelectableVoiceModel)
    .flatMap((model): WorkspaceVoiceModelDescriptor[] => {
      const transport = resolveVoiceModelTransport(model);
      if (transport === 'unsupported') return [];
      return [
        {
          id:
            model.authType === AuthType.QWEN_SUBSCRIPTION ||
            (idCounts.get(model.id) ?? 0) > 1
              ? publicAuxModelSelectorValue(getVoiceModelSelector(model))
              : model.id,
          ...(model.authType !== AuthType.USE_OPENAI
            ? { authType: model.authType }
            : {}),
          name: model.label || model.id,
          ...(model.baseUrl
            ? { baseUrl: publicProviderBaseUrl(model.baseUrl) }
            : {}),
          ...(model.contextWindowSize
            ? { contextWindow: model.contextWindowSize }
            : {}),
          channelKey: modelChannelKey(
            model.authType,
            model.id,
            model.baseUrl,
            model.envKey,
          ),
          transport,
        },
      ];
    });
}

export function hasConfiguredBatchVoiceTranscriptionModel(
  settings: LoadedSettings,
  opts: { env?: Readonly<Record<string, string | undefined>> } = {},
): boolean {
  for (const model of listAvailableVoiceModels(settings)) {
    if (model.transport !== 'qwen-asr-chat') {
      continue;
    }
    try {
      validateWorkspaceVoiceConfig(settings, model.id, opts);
      return true;
    } catch (err) {
      debugLogger.debug(
        `Skipping unavailable batch voice model '${model.id}': ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return false;
}

export function buildWorkspaceVoiceStatus(
  workspaceCwd: string,
  settings: LoadedSettings,
  modelSource?: VoiceModelSource,
  opts: { includeModels?: boolean } = {},
): WorkspaceVoiceStatus {
  const voiceModel = readVoiceModel(settings);
  return {
    v: 1,
    workspaceCwd,
    enabled: isVoiceEnabled(settings),
    mode: readVoiceMode(settings),
    language: readVoiceLanguage(settings),
    voiceModel: voiceModel ? publicAuxModelSelectorValue(voiceModel) : null,
    availableVoiceModels:
      opts.includeModels === false
        ? []
        : listAvailableVoiceModels(settings, modelSource),
  };
}

export function validateWorkspaceVoiceModel(
  settings: LoadedSettings,
  voiceModel: string,
  modelSource: VoiceModelSource = createVoiceModelSource(settings),
): WorkspaceVoiceModelDescriptor {
  assertVoiceModelSignedIn(voiceModel);
  const models = modelSource.getAllConfiguredModels();
  const matches = findVoiceModels(models, voiceModel);
  const displayModel = formatAuxModelSelectorForDisplay(voiceModel);
  if (matches.length === 0) {
    throw new WorkspaceVoiceError(
      400,
      'unknown_voice_model',
      `Voice model '${displayModel}' is not configured.`,
    );
  }
  if (matches.length > 1) {
    throw new WorkspaceVoiceError(
      400,
      'ambiguous_voice_model',
      `Voice model '${displayModel}' is ambiguous.`,
    );
  }
  const [model] = matches;
  if (!model || !isSelectableVoiceModel(model)) {
    throw new WorkspaceVoiceError(
      400,
      'unsupported_voice_model',
      `Voice model '${displayModel}' cannot be used for transcription.`,
    );
  }
  const transport = resolveVoiceModelTransport(model);
  if (transport === 'unsupported') {
    throw new WorkspaceVoiceError(
      400,
      'unsupported_voice_model',
      `Voice model '${displayModel}' cannot be used for transcription.`,
    );
  }
  return { id: model.id, transport };
}

export function validateWorkspaceVoiceConfig(
  settings: LoadedSettings,
  voiceModel: string,
  opts: {
    env?: Readonly<Record<string, string | undefined>>;
    modelSource?: VoiceModelSource;
  } = {},
): WorkspaceVoiceModelDescriptor {
  const descriptor = validateWorkspaceVoiceModel(
    settings,
    voiceModel,
    opts.modelSource,
  );
  try {
    const config = opts.modelSource ?? createVoiceModelSource(settings);
    if (descriptor.transport === 'qwen-asr-chat') {
      resolveVoiceTranscriptionConfig({
        config,
        settings,
        voiceModel,
        env: opts.env,
      });
    } else {
      resolveVoiceStreamConfig({
        config,
        settings,
        voiceModel,
        env: opts.env,
      });
    }
  } catch (err) {
    throw new WorkspaceVoiceError(
      400,
      'invalid_voice_model',
      err instanceof Error
        ? err.message
        : `Voice model '${formatAuxModelSelectorForDisplay(voiceModel)}' is not configured for transcription.`,
    );
  }
  return descriptor;
}

export function validateWorkspaceVoiceState(
  settings: LoadedSettings,
  update: WorkspaceVoiceStateUpdate,
  opts: {
    env?: Readonly<Record<string, string | undefined>>;
    modelSource?: VoiceModelSource;
  } = {},
): void {
  if (
    update.enabled === undefined &&
    update.mode === undefined &&
    update.language === undefined &&
    update.voiceModel === undefined
  ) {
    throw new WorkspaceVoiceError(
      400,
      'invalid_voice_update',
      EMPTY_WORKSPACE_VOICE_UPDATE_ERROR,
    );
  }
  const nextEnabled = update.enabled ?? isVoiceEnabled(settings);
  const nextVoiceModel = update.voiceModel ?? readVoiceModel(settings);
  if (update.voiceModel) {
    validateWorkspaceVoiceModel(settings, update.voiceModel, opts.modelSource);
  }
  if (!nextEnabled) {
    return;
  }
  if (!nextVoiceModel) {
    throw new WorkspaceVoiceError(
      400,
      'voice_model_required',
      'A valid voiceModel is required before enabling voice.',
    );
  }
  validateWorkspaceVoiceConfig(settings, nextVoiceModel, opts);
}

export async function transcribeWorkspaceVoiceAudio(
  input: WorkspaceVoiceTranscriptionInput,
): Promise<WorkspaceVoiceTranscriptionResult> {
  const descriptor = validateWorkspaceVoiceModel(
    input.settings,
    input.voiceModel,
    input.modelSource,
  );
  if (descriptor.transport !== 'qwen-asr-chat') {
    throw new WorkspaceVoiceError(
      400,
      'unsupported_voice_model',
      `Voice model '${formatAuxModelSelectorForDisplay(input.voiceModel)}' requires realtime transcription, which is not supported by this daemon endpoint.`,
    );
  }
  const text = await transcribeVoiceAudio(
    { data: input.data, mimeType: input.mimeType },
    {
      config: input.modelSource ?? createVoiceModelSource(input.settings),
      settings: input.settings,
      voiceModel: input.voiceModel,
      env: input.env,
      abortSignal: input.abortSignal,
    },
  );
  return {
    text,
    model: publicAuxModelSelectorValue(input.voiceModel),
    transport: descriptor.transport,
  };
}
