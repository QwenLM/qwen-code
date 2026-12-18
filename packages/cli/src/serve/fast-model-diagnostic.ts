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
  if (!selector) return undefined;
  const hasControlChars = Array.from(selector).some((char) => {
    const code = char.codePointAt(0)!;
    return code < 0x20 || code === 0x7f;
  });
  if (
    selector.includes('://') ||
    /[?#@\s]/.test(selector) ||
    hasControlChars ||
    selector.startsWith('/') ||
    selector.startsWith('\\') ||
    selector.length > 200
  ) {
    return undefined;
  }
  return selector;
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
  const safeDisplay = publicModelDisplay(raw);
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
    let authQualified = false;
    try {
      const rawSelector = resolveModelId(raw);
      if (!rawSelector) return invalid('malformed_selector');
      authQualified = Boolean(rawSelector.authType);
      if (rawSelector.authType) {
        selector = rawSelector;
      } else {
        if (!resolvedCliConfig.authType) {
          return invalid('no_active_auth');
        }
        selector = resolveModelId(raw, {
          currentAuthType: resolvedCliConfig.authType,
          getAvailableModels: () =>
            modelsConfig.getAllConfiguredModels([resolvedCliConfig.authType!]),
        });
        if (!selector) return invalid('malformed_selector');
      }
    } catch {
      return invalid('malformed_selector');
    }

    const available = selector.authType
      ? modelsConfig.getAllConfiguredModels([selector.authType])
      : modelsConfig.getAllConfiguredModels();
    const matches = available.filter((model) => model.id === selector.modelId);
    const usable = matches.filter(
      (model) => !model.voiceOnly && !model.imageOnly && !model.visionOnly,
    );
    // Never echo an unrecognized bare string: a pasted credential could look
    // like a bare model id. Show auth-qualified selectors or ids that matched a
    // configured model.
    const display =
      safeDisplay && (authQualified || matches.length > 0)
        ? safeDisplay
        : undefined;
    if (usable.length === 0) {
      return invalid(
        matches.length > 0 ? 'unsupported_role' : 'model_not_found',
        display,
      );
    }

    const pinnedEndpoint = raw.split('\0')[1] || undefined;
    const pinnedMatches =
      pinnedEndpoint !== undefined
        ? usable.filter((model) => model.baseUrl === pinnedEndpoint)
        : [];
    // Mirror Config.getFastModel(): a matching pin selects that declared row,
    // while an unmatched pin is dropped and resolves through the default
    // first-match path (plain id first), so it is not reported as invalid.
    const chosen =
      pinnedMatches.length > 0
        ? (pinnedMatches.find((model) => model.registryBaseUrl !== undefined) ??
          pinnedMatches[0]!)
        : (usable.find((model) => model.registryBaseUrl === undefined) ??
          usable[0]!);
    // Default side-query routing inherits the main model's resolved credential
    // whenever the target shares its auth type (applyResolvedModelConfig's
    // inheritCredentials for non-isolated routes), regardless of envKey.
    const inheritsParentCredential =
      Boolean(resolvedCliConfig.apiKey) &&
      chosen.authType === resolvedCliConfig.authType;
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
