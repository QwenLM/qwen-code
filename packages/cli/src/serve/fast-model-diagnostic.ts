/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '@qwen-code/serve/support/utils/modelConfigUtils.js';
import { publicAuxModelSelectorValue } from '@qwen-code/serve/support/utils/aux-model-selector.js';
import type {
  DaemonFastModelDiagnostic,
  DaemonFastModelIssue,
} from '@qwen-code/sdk/daemon';

export interface DiagnoseFastModelInputs {
  fastModel: unknown;
  settings: Settings;
  environment: Readonly<Record<string, string | undefined>>;
}

function invalid(
  issue: DaemonFastModelIssue,
  model?: string,
): DaemonFastModelDiagnostic {
  return {
    state: 'invalid',
    issue,
    ...(model ? { model } : {}),
  };
}

function publicModelDisplay(raw: string): string | undefined {
  const selector = publicAuxModelSelectorValue(raw).split('\0', 1)[0]?.trim();
  return selector || undefined;
}

/**
 * Static validity check for the configured fast model. Mirrors
 * `Config.getFastModel` resolution without making any network call. Returns
 * `undefined` when the environment cannot be evaluated so callers can omit
 * the diagnostic instead of failing the settings request.
 */
export function diagnoseFastModelSetting(
  inputs: DiagnoseFastModelInputs,
): DaemonFastModelDiagnostic | undefined {
  const { fastModel, settings } = inputs;
  if (fastModel === undefined || fastModel === null) {
    return { state: 'unset' };
  }
  if (typeof fastModel !== 'string') {
    return invalid('malformed_selector');
  }
  const raw = fastModel.trim();
  if (!raw) return { state: 'unset' };
  const display = publicModelDisplay(raw);
  const env = { ...inputs.environment };

  try {
    const selectedAuthType =
      settings.security?.auth?.selectedType ?? getAuthTypeFromEnv(env);
    const resolvedCliConfig = resolveCliGenerationConfig({
      argv: {},
      settings,
      selectedAuthType,
      env,
    });
    const modelsConfig = new ModelsConfig({
      initialAuthType: resolvedCliConfig.authType,
      modelProvidersConfig: settings.modelProviders,
      providerProtocolConfig: settings.providerProtocol,
      generationConfig: resolvedCliConfig.generationConfig,
      generationConfigSources: resolvedCliConfig.sources,
    });

    let selector: ReturnType<typeof resolveModelId>;
    try {
      const rawSelector = resolveModelId(raw);
      if (!rawSelector) return invalid('malformed_selector', display);
      if (rawSelector.authType) {
        selector = rawSelector;
      } else {
        if (!resolvedCliConfig.authType) {
          return invalid('no_active_auth', display);
        }
        selector = resolveModelId(raw, {
          currentAuthType: resolvedCliConfig.authType,
          getAvailableModels: () =>
            modelsConfig.getAllConfiguredModels([resolvedCliConfig.authType!]),
        });
        if (!selector) return invalid('malformed_selector', display);
      }
    } catch {
      return invalid('malformed_selector', display);
    }

    const available = selector.authType
      ? modelsConfig.getAllConfiguredModels([selector.authType])
      : modelsConfig.getAllConfiguredModels();
    const matches = available.filter((model) => model.id === selector.modelId);
    const usable = matches.filter(
      (model) => !model.voiceOnly && !model.imageOnly && !model.visionOnly,
    );
    if (usable.length === 0) {
      return invalid(
        matches.length > 0 ? 'unsupported_role' : 'model_not_found',
        display,
      );
    }

    const pinnedEndpoint = raw.split('\0')[1] || undefined;
    let candidates = usable;
    if (pinnedEndpoint !== undefined) {
      candidates = usable.filter((model) => model.baseUrl === pinnedEndpoint);
      if (candidates.length === 0) {
        return invalid('endpoint_pin_mismatch', display);
      }
    }
    const chosen =
      candidates.find((model) => model.registryBaseUrl !== undefined) ??
      candidates[0]!;
    const parentModel =
      resolvedCliConfig.authType && resolvedCliConfig.model
        ? modelsConfig.getResolvedModel(
            resolvedCliConfig.authType,
            resolvedCliConfig.model,
            resolvedCliConfig.registryBaseUrl ?? undefined,
          )
        : undefined;
    const inheritsParentCredential =
      Boolean(resolvedCliConfig.apiKey) &&
      chosen.authType === resolvedCliConfig.authType &&
      parentModel !== undefined &&
      parentModel.envKey === chosen.envKey &&
      (pinnedEndpoint === undefined || pinnedEndpoint === parentModel.baseUrl);
    if (
      !inheritsParentCredential &&
      chosen.envKey &&
      Object.keys(env).length > 0 &&
      !env[chosen.envKey]?.trim()
    ) {
      return invalid('missing_credential', display);
    }

    return { state: 'ok', ...(display ? { model: display } : {}) };
  } catch {
    return undefined;
  }
}
