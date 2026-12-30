/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  sanitizeUrlCredentials,
  STATUS_SCHEMA_VERSION,
  type ServeStatusCell,
} from './workspace-mcp-status.js';

export interface ServeWorkspaceProviderCurrent {
  authType?: string;
  modelId?: string;
  baseUrl?: string;
}

export interface ServeWorkspaceProviderModel {
  modelId: string;
  baseModelId: string;
  name: string;
  description?: string | null;
  contextLimit?: number;
  modalities?: {
    image?: boolean;
  };
  baseUrl?: string;
  isCurrent: boolean;
  isRuntime: boolean;
  configOptions?: unknown[];
}

export interface ServeWorkspaceProviderStatus extends ServeStatusCell {
  kind: 'model_provider';
  authType: string;
  current: boolean;
  models: ServeWorkspaceProviderModel[];
}

export interface ServeWorkspaceProvidersStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  current?: ServeWorkspaceProviderCurrent;
  providers: ServeWorkspaceProviderStatus[];
  errors?: ServeStatusCell[];
}

export interface KernelModelLike {
  readonly source: string;
  readonly key: string;
  readonly displayName: string;
  readonly enabled?: boolean;
  readonly capabilities: {
    readonly vision: boolean;
    readonly reasoning: {
      readonly supported: boolean;
      readonly supportedEfforts: readonly string[];
    };
  };
  readonly limits: {
    readonly maxContextTokens: number;
  };
}

export interface CustomProviderInfoLike {
  readonly providerId: string;
  readonly protocol: string;
  readonly baseUrl: string;
}

export interface WorkspaceProvidersHost {
  resolve(params: Record<string, unknown>): {
    readonly workspaceCwd: string;
    readonly hasSession: boolean;
    readonly listModels?: () => Promise<readonly KernelModelLike[]>;
    readonly getCurrentModelKey?: () => string;
    readonly listCustomProviders?: () => Promise<
      readonly CustomProviderInfoLike[]
    >;
  };
}

export function mapProviderAuthType(
  source: string,
  custom: CustomProviderInfoLike | undefined,
): string {
  if (!custom) return source;
  switch (custom.protocol) {
    case 'openai':
    case 'openai-responses':
      return 'openai';
    case 'anthropic':
      return 'anthropic';
    case 'gemini':
      return 'gemini';
    default:
      return source;
  }
}

export function stripProviderPrefix(
  modelKey: string,
  providerId: string,
): string {
  const slashPrefix = `${providerId}/`;
  if (modelKey.startsWith(slashPrefix)) {
    return modelKey.slice(slashPrefix.length);
  }
  const colonPrefix = `${providerId}:`;
  if (modelKey.startsWith(colonPrefix)) {
    return modelKey.slice(colonPrefix.length);
  }
  return modelKey;
}

function buildReasoningConfigOptions(
  supportedEfforts: readonly string[],
): unknown[] | undefined {
  if (supportedEfforts.length === 0) return undefined;
  return [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      options: supportedEfforts.map((value) => ({ value, name: value })),
    },
  ];
}

export function projectWorkspaceProvidersStatus(
  workspaceCwd: string,
  input: {
    readonly models: readonly KernelModelLike[];
    readonly currentModelKey: string;
    readonly customProviders: readonly CustomProviderInfoLike[];
  },
): ServeWorkspaceProvidersStatus {
  const customById = new Map(
    input.customProviders.map((provider) => [provider.providerId, provider]),
  );
  const currentKey = input.currentModelKey.trim();
  const grouped = new Map<string, ServeWorkspaceProviderStatus>();
  let current: ServeWorkspaceProviderCurrent | undefined;

  const enabledModels = input.models.filter((model) => model.enabled !== false);
  const exactCurrentKey =
    currentKey.length > 0 &&
    enabledModels.some((model) => model.key === currentKey)
      ? currentKey
      : undefined;
  let matchedFallbackCurrent = false;

  for (const model of enabledModels) {
    const custom = customById.get(model.source);
    const authType = mapProviderAuthType(model.source, custom);
    let provider = grouped.get(authType);
    if (!provider) {
      provider = {
        kind: 'model_provider',
        status: 'ok',
        authType,
        current: false,
        models: [],
      };
      grouped.set(authType, provider);
    }

    const baseModelId = stripProviderPrefix(model.key, model.source);
    let isCurrent = false;
    if (exactCurrentKey !== undefined) {
      isCurrent = model.key === exactCurrentKey;
    } else if (
      !matchedFallbackCurrent &&
      currentKey.length > 0 &&
      baseModelId === currentKey
    ) {
      isCurrent = true;
      matchedFallbackCurrent = true;
    }
    const baseUrl = custom?.baseUrl
      ? sanitizeUrlCredentials(custom.baseUrl)
      : undefined;
    const configOptions = model.capabilities.reasoning.supported
      ? buildReasoningConfigOptions(
          model.capabilities.reasoning.supportedEfforts,
        )
      : undefined;

    provider.models.push({
      modelId: model.key,
      baseModelId,
      name: model.displayName || baseModelId,
      ...(model.limits.maxContextTokens > 0
        ? { contextLimit: model.limits.maxContextTokens }
        : {}),
      ...(model.capabilities.vision ? { modalities: { image: true } } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      isCurrent,
      isRuntime: false,
      ...(configOptions ? { configOptions } : {}),
    });

    if (isCurrent) {
      provider.current = true;
      current = {
        authType,
        modelId: model.key,
        ...(baseUrl ? { baseUrl } : {}),
      };
    }
  }

  if (!current && currentKey.length > 0) {
    current = { modelId: currentKey };
  }

  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    ...(current ? { current } : {}),
    providers: [...grouped.values()],
  };
}

export async function handleWorkspaceProvidersStatus(
  params: Record<string, unknown>,
  host: WorkspaceProvidersHost,
): Promise<ServeWorkspaceProvidersStatus> {
  const resolved = host.resolve(params);
  if (!resolved.hasSession || !resolved.listModels) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: false,
      providers: [],
    };
  }
  try {
    const [models, customProviders] = await Promise.all([
      resolved.listModels(),
      resolved.listCustomProviders
        ? resolved.listCustomProviders().catch(() => [])
        : Promise.resolve([]),
    ]);
    return projectWorkspaceProvidersStatus(resolved.workspaceCwd, {
      models,
      currentModelKey: resolved.getCurrentModelKey?.() ?? '',
      customProviders,
    });
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: true,
      providers: [],
      errors: [
        {
          kind: 'providers',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
