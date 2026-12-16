/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { AUTH_ENV_MAPPINGS } from '@qwen-code/qwen-code-core/models/constants.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import type { AvailableModel } from '@qwen-code/qwen-code-core/models/types.js';
import {
  buildAcpModelOptions,
  publicProviderBaseUrl,
} from '@qwen-code/serve/support/utils/acpModelUtils.js';
import { filterModelEntriesForDisplay } from '@qwen-code/serve/support/utils/model-display-order.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { getAuthTypeFromEnv } from '../utils/modelConfigUtils.js';

type Snapshot = ReturnType<typeof readSettingsSnapshot>;
type PolicyKey = 'serve.newSessionModel' | 'serve.subSessionModel';
export function isSessionModelPolicy(key: string): key is PolicyKey {
  return key === 'serve.newSessionModel' || key === 'serve.subSessionModel';
}

// Even unique ACP selectors omit the endpoint. Bind pins and inheritance to
// the same channel attributes as the live ACP catalog, not to a display id.
function channel(auth: string, id: string, url?: string, envKey?: string) {
  return createHash('sha256')
    .update(JSON.stringify([auth, id, url, envKey]))
    .digest('hex');
}

function sameOrCompatibleAuthType(
  selected: string | undefined,
  authType: string,
): boolean {
  if (!selected) return true;
  if (selected === authType) return true;
  return (
    (selected === 'openai' || selected === 'openai-responses') &&
    (authType === 'openai' || authType === 'openai-responses')
  );
}

function currentAuthType(
  loaded: Snapshot,
  environment: Readonly<NodeJS.ProcessEnv>,
) {
  return (
    loaded.merged.security?.auth?.selectedType ??
    getAuthTypeFromEnv({ ...environment })
  );
}

function effectiveChannelBaseUrl(
  model: AvailableModel,
  loaded: Snapshot,
  environment: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  if (
    model.registryBaseUrl !== undefined &&
    model.registryBaseUrl.trim() !== ''
  ) {
    return publicProviderBaseUrl(model.registryBaseUrl);
  }
  const envKeys =
    AUTH_ENV_MAPPINGS[model.authType as keyof typeof AUTH_ENV_MAPPINGS]
      ?.baseUrl ?? [];
  for (const key of envKeys) {
    const value = environment[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return publicProviderBaseUrl(value);
    }
  }
  const auth = loaded.merged.security?.auth;
  if (
    auth?.baseUrl &&
    auth.baseUrl.trim() !== '' &&
    model.authType !== AuthType.QWEN_OAUTH &&
    model.authType !== AuthType.QWEN_SUBSCRIPTION &&
    sameOrCompatibleAuthType(auth.selectedType, model.authType)
  ) {
    return publicProviderBaseUrl(auth.baseUrl);
  }
  return model.baseUrl === undefined
    ? undefined
    : publicProviderBaseUrl(model.baseUrl);
}

const currentModels = z.object({
  currentModelId: z.string(),
  availableModels: z.array(
    z.object({
      modelId: z.string(),
      _meta: z
        .object({
          authType: z.string(),
          baseModelId: z.string(),
          baseUrl: z.string().optional(),
          envKey: z.string().optional(),
          isRuntime: z.boolean(),
        })
        .optional(),
    }),
  ),
});

function confirmedModelSelection(models: unknown) {
  const state = currentModels.safeParse(models);
  if (!state.success) return undefined;
  const meta = state.data.availableModels.find(
    (row) => row.modelId === state.data.currentModelId,
  )?._meta;
  return meta && !meta.isRuntime
    ? { modelId: state.data.currentModelId, meta }
    : undefined;
}

export function confirmedModelChannel(models: unknown) {
  const selection = confirmedModelSelection(models);
  if (!selection) return undefined;
  const rawBaseUrl = selection.meta.baseUrl;
  const baseUrl =
    rawBaseUrl === undefined ? undefined : publicProviderBaseUrl(rawBaseUrl);
  if (rawBaseUrl !== undefined && baseUrl === undefined) return undefined;
  return channel(
    selection.meta.authType,
    selection.meta.baseModelId,
    baseUrl,
    selection.meta.envKey,
  );
}

export function resolveConfirmedModelChannel(models: unknown) {
  return confirmedModelChannel(models);
}

function catalog(
  loaded: Snapshot,
  environment: Readonly<NodeJS.ProcessEnv> = {},
) {
  const { merged } = loaded;
  const config = new ModelsConfig({
    modelProvidersConfig: merged.modelProviders,
    providerProtocolConfig: merged.providerProtocol,
  });
  const currentAuth = currentAuthType(loaded, environment);
  const enforcedType = merged.security?.auth?.enforcedType;
  const discovered = config.getSubscriptionModelIds();
  return filterModelEntriesForDisplay(
    buildAcpModelOptions(config.getAllConfiguredModels()),
  )
    .filter(
      ({ model }) =>
        !model.isRuntimeModel &&
        !model.visionOnly &&
        (!enforcedType || model.authType === enforcedType) &&
        (model.authType !== AuthType.QWEN_OAUTH ||
          currentAuth === AuthType.QWEN_OAUTH) &&
        (model.authType !== AuthType.QWEN_SUBSCRIPTION ||
          discovered.includes(model.id)),
    )
    .map(({ model, modelId }) => {
      const value = channel(
        model.authType,
        model.id,
        effectiveChannelBaseUrl(model, loaded, environment),
        model.envKey,
      );
      return {
        value,
        modelId,
        baseModelId: model.id,
        label: `${model.label} · ${model.authType} · ${value.slice(0, 6)}`,
      };
    });
}

export function isWebShellSessionSource(sourceType?: string): boolean {
  return !sourceType || sourceType === 'default' || sourceType === 'vscode';
}

export function createsThreadSession(
  sessionScope: 'single' | 'thread' | undefined,
  body: Record<string, unknown>,
  requestedSessionId?: string,
): boolean {
  return (
    sessionScope === 'thread' ||
    body['planMode'] === true ||
    body['automaticMemory'] === 'off' ||
    requestedSessionId !== undefined ||
    (body['branch'] !== undefined && body['branch'] !== null) ||
    (body['worktree'] !== undefined && body['worktree'] !== null)
  );
}

export function policyOptions(
  loaded: Snapshot,
  key: PolicyKey,
  environment: Readonly<NodeJS.ProcessEnv> = {},
) {
  const options = [{ value: 'default', label: 'Agent default' }];
  if (key === 'serve.subSessionModel')
    options.push({ value: 'inherit', label: 'Parent’s current model' });
  try {
    const rows = catalog(loaded, environment);
    const seenValues = new Set<string>();
    for (const { value, label } of rows) {
      if (seenValues.has(value)) continue;
      seenValues.add(value);
      options.push({ value, label });
    }
  } catch {
    // A broken provider catalog must not block resetting a stale policy.
  }
  return options;
}

export function validPolicyWrite(
  cwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  key: string,
  scope: string,
  value: unknown,
) {
  if (!isSessionModelPolicy(key)) return true;
  if (scope !== 'workspace') return false;
  if (value === undefined) return true;
  try {
    const loaded = readSettingsSnapshot(cwd, {
      environment,
      workspaceTrusted: true,
      tolerateUnsupportedVersion: true,
    });
    return policyOptions(loaded, key, environment).some(
      (option) => option.value === value,
    );
  } catch {
    return false;
  }
}

export function readsInheritedSubSessionPolicy(cwd: string): boolean {
  try {
    return (
      readSettingsSnapshot(cwd, {
        environment: {},
        workspaceTrusted: true,
        tolerateUnsupportedVersion: true,
      }).workspace.settings.serve?.subSessionModel === 'inherit'
    );
  } catch {
    return false;
  }
}

export async function resolveSessionModelPolicy(
  cwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  parent?: () => Promise<string | undefined>,
) {
  let loaded: Snapshot;
  try {
    loaded = readSettingsSnapshot(cwd, {
      environment,
      workspaceTrusted: true,
      tolerateUnsupportedVersion: true,
    });
  } catch {
    // Keep the previous agent-default behavior when settings cannot be read.
    return undefined;
  }
  const serve = loaded.workspace.settings.serve;
  let value = parent ? serve?.subSessionModel : serve?.newSessionModel;
  if (value === undefined || value === 'default') return undefined;
  if (parent && value === 'inherit') {
    const parentChannel = await parent();
    if (!parentChannel)
      throw new Error(
        'Cannot confirm the parent model. Specify a model explicitly.',
      );
    try {
      loaded = readSettingsSnapshot(cwd, {
        environment,
        workspaceTrusted: true,
        tolerateUnsupportedVersion: true,
      });
    } catch {
      return undefined;
    }
    const freshValue = loaded.workspace.settings.serve?.subSessionModel;
    if (freshValue === undefined || freshValue === 'default') return undefined;
    value = freshValue === 'inherit' ? parentChannel : freshValue;
  }
  try {
    const matches = catalog(loaded, environment).filter(
      (row) => row.value === value,
    );
    if (matches.length > 0) return { modelServiceId: matches[0]!.modelId };
  } catch {
    // Do not expose provider configuration through a delegation error.
  }
  throw new SessionStartupConfigError(
    'invalid_startup_config',
    'The selected model channel is unavailable in the target workspace. Choose another model or reset the workspace policy.',
  );
}
