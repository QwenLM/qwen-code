/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import {
  loadSettings,
  readModelPolicyOptions,
  readSettingsSnapshot,
} from '@qwen-code/settings/config/settings.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '../support/utils/modelConfigUtils.js';
import { snapshotProcessEnv } from '../env-snapshot.js';
import {
  isStreamingVoiceModel,
  resolveVoiceTranscriptionConfig,
  type VoiceModelLookup,
} from '../support/services/voice-transcriber.js';

/**
 * Fully-validated voice context for a daemon workspace. The browser captures
 * audio and streams raw PCM to `/voice/stream`; the daemon resolves the
 * configured voice model here (reusing the CLI voice resolver) and transcribes
 * server-side so provider credentials never reach the client.
 */
export interface DaemonVoiceContext {
  settings: LoadedSettings;
  /** A `ModelsConfig` — satisfies the resolver's structural `getAllConfiguredModels`. */
  models: VoiceModelLookup;
  env?: Readonly<Record<string, string | undefined>>;
  voiceModel: string;
  /** True for realtime models (open an upstream WS); false → batch on stop. */
  streaming: boolean;
}

function readVoiceModel(settings: LoadedSettings): string | undefined {
  const raw = (settings.merged as { voiceModel?: unknown }).voiceModel;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Build a `ModelsConfig` from workspace settings, mirroring
 * `workspace-providers-status.ts` so the daemon resolves the same configured
 * models the CLI would — without constructing a full CLI `Config`.
 */
function buildModelsConfig(
  settings: LoadedSettings,
  env: Readonly<Record<string, string | undefined>>,
): ModelsConfig {
  const merged = settings.merged;
  const selectedAuthType =
    merged.security?.auth?.selectedType ?? getAuthTypeFromEnv(env);
  const resolvedCliConfig = resolveCliGenerationConfig({
    argv: {},
    settings: merged,
    selectedAuthType,
    env,
  });
  return new ModelsConfig({
    initialAuthType: resolvedCliConfig.authType,
    modelProvidersConfig: merged.modelProviders,
    providerProtocolConfig: merged.providerProtocol,
    // Managed model policy (issue #12805): the allowlist with its
    // workspace-only exemption and the operator builtins disable.
    ...readModelPolicyOptions(settings),
    generationConfig: resolvedCliConfig.generationConfig,
    generationConfigSources: resolvedCliConfig.sources,
  });
}

/**
 * Load and validate the workspace's voice configuration. Throws when voice is
 * not usable (no `voiceModel` configured, model not transcribable, missing
 * baseUrl/apiKey) — the throw message is a safe, user-facing reason.
 */
export function loadDaemonVoiceContext(
  workspaceCwd: string,
  options: {
    env?: Readonly<Record<string, string | undefined>>;
    workspaceTrusted?: boolean;
  } = {},
): DaemonVoiceContext {
  const settings =
    options.env && options.workspaceTrusted !== undefined
      ? readSettingsSnapshot(workspaceCwd, {
          environment: options.env,
          workspaceTrusted: options.workspaceTrusted,
          tolerateUnsupportedVersion: true,
        })
      : loadSettings(
          workspaceCwd,
          options.env
            ? {
                skipLoadEnvironment: true,
                skipWorkspaceSettings: options.workspaceTrusted === false,
                workspaceTrusted: options.workspaceTrusted,
                preserveInvalidWorkspaceSettings: true,
              }
            : options.workspaceTrusted === false
              ? {
                  consumeCorruptionEnvVars: true,
                  skipLoadEnvironment: true,
                  skipWorkspaceSettings: true,
                  workspaceTrusted: false,
                  preserveInvalidWorkspaceSettings: true,
                }
              : options.workspaceTrusted === true
                ? {
                    workspaceTrusted: true,
                    preserveInvalidWorkspaceSettings: true,
                  }
                : {
                    consumeCorruptionEnvVars: true,
                    preserveInvalidWorkspaceSettings: true,
                  },
        );
  const voiceModel = readVoiceModel(settings);
  if (!voiceModel) {
    throw new Error('No voice model is configured for this workspace.');
  }
  const models = buildModelsConfig(
    settings,
    options.env ?? snapshotProcessEnv(),
  );
  // Validates transcribable + baseUrl + apiKey presence (throws otherwise).
  resolveVoiceTranscriptionConfig({
    config: models,
    settings,
    voiceModel,
    env: options.env,
  });
  return {
    settings,
    models,
    ...(options.env ? { env: options.env } : {}),
    voiceModel,
    streaming: isStreamingVoiceModel(voiceModel),
  };
}
