/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type { SessionRewindParams } from '@qwen-code/acp-protocol/child/families/history.js';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  type Config,
  type Model,
} from '@qwen-code/core';
import {
  getGlobalQwenDirLite,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import { isRecord } from '../../legacy-settings-keys.js';
import { stripJsonc } from '../../legacy-settings-migration.js';
import { normalizeSessionId } from '../session-id.js';
import {
  buildLegacyChannelIdentityLookup,
  findMatchingModel,
  readSettingsRoot,
  resolveEffectiveChannelBaseUrl,
  resolveModelAuthType,
  sanitizeProviderBaseUrl,
  type SessionContextConfig,
} from './session-context.js';
import type { SessionRewindExtHandler } from './session-rewind.js';
import { SESSION_TITLE_MAX_LENGTH } from './session-title.js';
import {
  stripProviderPrefix,
  type CustomProviderInfoLike,
} from './workspace-providers-status.js';

export const VSCODE_DIRECT_EXT_METHODS = {
  deleteSession: 'deleteSession',
  renameSession: 'renameSession',
  rewindSession: 'rewindSession',
  getAccountInfo: 'getAccountInfo',
} as const;

export type VscodeDirectExtHandler = (
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type AccountInfoConfig = Partial<SessionContextConfig> &
  Partial<
    Pick<Config, 'getContentGeneratorConfig' | 'getSessionArtifactProjectRoot'>
  >;

interface AccountCustomProviderInfo extends CustomProviderInfoLike {
  readonly defaultModelId?: string;
  readonly models?: ReadonlyArray<{ readonly id?: string }>;
}

export interface VscodeDirectHost {
  isLive(sessionId: string): boolean;
  getPrimaryDirectory(): string;
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): AccountInfoConfig | undefined;
  getSessionProjectRoot(sessionId: string): string | undefined;
  isTrusted?(workspaceDir: string): boolean;
  closeLiveSession?(sessionId: string): Promise<void>;
  deleteSession(projectDir: string, sessionId: string): Promise<boolean>;
  setSessionTitle(sessionId: string, title: string): Promise<void>;
  renameSession(
    projectDir: string,
    sessionId: string,
    title: string,
  ): Promise<unknown>;
  markManualTitle?(sessionId: string, fn: () => Promise<void>): Promise<void>;
  rewindSession: SessionRewindExtHandler;
  /** Optional override for reading unexpanded raw settings (primarily for testing). */
  readRawSettings?(workspaceCwd: string): Record<string, unknown> | undefined;
}

const ENV_VAR_REF_RE =
  /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/;

function parseSessionId(value: unknown): string {
  if (typeof value !== 'string') {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..')
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  return normalizeSessionId(trimmed);
}

function parseOptionalCwd(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw RequestError.invalidParams(undefined, 'Invalid cwd');
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isSessionNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'SESSION_NOT_FOUND'
  );
}

function readJsoncFile(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const parsed: unknown = JSON.parse(
      stripJsonc(readFileSync(filePath, 'utf8')),
    );
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function mergeRawSettings(
  userSettings: Record<string, unknown> | undefined,
  workspaceSettings: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!userSettings && !workspaceSettings) return undefined;
  if (!workspaceSettings) return userSettings;
  if (!userSettings) return workspaceSettings;
  const merged: Record<string, unknown> = {
    ...userSettings,
    ...workspaceSettings,
  };
  if (
    isRecord(userSettings['providers']) &&
    isRecord(workspaceSettings['providers'])
  ) {
    const mergedProviders: Record<string, unknown> = {
      ...userSettings['providers'],
    };
    for (const [providerId, wsEntry] of Object.entries(
      workspaceSettings['providers'],
    )) {
      const userEntry = mergedProviders[providerId];
      mergedProviders[providerId] =
        isRecord(userEntry) && isRecord(wsEntry)
          ? { ...userEntry, ...wsEntry }
          : wsEntry;
    }
    merged['providers'] = mergedProviders;
  }
  if (
    isRecord(userSettings['modelProviders']) &&
    isRecord(workspaceSettings['modelProviders'])
  ) {
    merged['modelProviders'] = {
      ...userSettings['modelProviders'],
      ...workspaceSettings['modelProviders'],
    };
  }
  return merged;
}

function readRawSettingsFromDisk(
  workspaceCwd: string,
  includeWorkspace: boolean,
): Record<string, unknown> | undefined {
  const userPath = path.join(getGlobalQwenDirLite(), 'settings.json');
  const projectPath = path.join(
    workspaceCwd,
    SETTINGS_DIRECTORY_NAME,
    'settings.json',
  );
  const localPath = path.join(
    workspaceCwd,
    SETTINGS_DIRECTORY_NAME,
    'settings.local.json',
  );
  const resolvedUserPath = path.resolve(userPath);
  const userSettings = readJsoncFile(userPath);
  const projectSettings =
    !includeWorkspace || path.resolve(projectPath) === resolvedUserPath
      ? undefined
      : readJsoncFile(projectPath);
  const localSettings =
    !includeWorkspace || path.resolve(localPath) === resolvedUserPath
      ? undefined
      : readJsoncFile(localPath);
  return mergeRawSettings(
    mergeRawSettings(userSettings, projectSettings),
    localSettings,
  );
}

function extractEnvVarName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.trim().match(ENV_VAR_REF_RE);
  return match?.[1] ?? match?.[2];
}

function splitModelKey(modelKey: string): {
  providerId?: string;
  baseModelId: string;
} {
  const slashIdx = modelKey.indexOf('/');
  if (slashIdx > 0 && slashIdx < modelKey.length - 1) {
    return {
      providerId: modelKey.slice(0, slashIdx),
      baseModelId: modelKey.slice(slashIdx + 1),
    };
  }
  const colonIdx = modelKey.indexOf(':');
  if (colonIdx > 0 && colonIdx < modelKey.length - 1) {
    return {
      providerId: modelKey.slice(0, colonIdx),
      baseModelId: modelKey.slice(colonIdx + 1),
    };
  }
  return { baseModelId: modelKey };
}

function readOriginalSettingsFromConfig(
  config: AccountInfoConfig | undefined,
  includeWorkspace: boolean,
): Record<string, unknown> | undefined {
  const loaded = config?.getLoadedSettings?.();
  if (!loaded) return undefined;
  const trustProject = includeWorkspace && loaded.isTrusted !== false;
  const layers: Array<Record<string, unknown> | undefined> = [
    isRecord(loaded.user?.originalSettings)
      ? (loaded.user.originalSettings as Record<string, unknown>)
      : undefined,
    trustProject && isRecord(loaded.project?.originalSettings)
      ? (loaded.project.originalSettings as Record<string, unknown>)
      : undefined,
    trustProject && isRecord(loaded.local?.originalSettings)
      ? (loaded.local.originalSettings as Record<string, unknown>)
      : undefined,
    isRecord(loaded.flag?.originalSettings)
      ? (loaded.flag.originalSettings as Record<string, unknown>)
      : undefined,
  ];
  let merged: Record<string, unknown> | undefined;
  for (const layer of layers) {
    merged = mergeRawSettings(merged, layer);
  }
  return merged;
}

function resolveApiKeyEnvKey(
  authType: string | null,
  providerId: string | undefined,
  baseModelId: string | undefined,
  rawSettings: Record<string, unknown> | undefined,
): string | null {
  if (
    authType === QWEN_SUBSCRIPTION_PROVIDER_ID ||
    authType === 'qwen-oauth' ||
    !rawSettings
  ) {
    return null;
  }

  const lookupProviderId = providerId ?? authType ?? undefined;

  if (lookupProviderId && baseModelId) {
    const legacyChannels = buildLegacyChannelIdentityLookup(rawSettings);
    const legacy = legacyChannels.get(`${lookupProviderId}\0${baseModelId}`);
    if (legacy?.envKey) return legacy.envKey;
  }

  const providers = isRecord(rawSettings['providers'])
    ? rawSettings['providers']
    : undefined;
  if (lookupProviderId && providers && isRecord(providers[lookupProviderId])) {
    const envVar = extractEnvVarName(providers[lookupProviderId]['apiKey']);
    if (envVar) return envVar;
  }

  return null;
}

export function createVscodeDirectHandlers(
  host: VscodeDirectHost,
): Array<[string, VscodeDirectExtHandler]> {
  const handleDeleteSession: VscodeDirectExtHandler = async (params) => {
    const sessionId = parseSessionId(params['sessionId']);
    const requestedCwd = parseOptionalCwd(params['cwd']);
    const live = host.isLive(sessionId);
    const projectDir = live
      ? (host.getSessionProjectRoot(sessionId) ??
        requestedCwd ??
        host.getPrimaryDirectory())
      : (requestedCwd ?? host.getPrimaryDirectory());
    if (live && host.closeLiveSession) {
      await host.closeLiveSession(sessionId);
    }
    const success = await host.deleteSession(projectDir, sessionId);
    return { success };
  };

  const handleRenameSession: VscodeDirectExtHandler = async (params) => {
    const sessionId = parseSessionId(params['sessionId']);
    const rawTitle = params['title'];
    if (typeof rawTitle !== 'string' || rawTitle.trim().length === 0) {
      throw RequestError.invalidParams(undefined, 'Invalid or missing title');
    }
    if (rawTitle.length > SESSION_TITLE_MAX_LENGTH) {
      throw RequestError.invalidParams(
        undefined,
        `Title too long (max ${SESSION_TITLE_MAX_LENGTH} chars)`,
      );
    }
    const requestedCwd = parseOptionalCwd(params['cwd']);

    if (host.isLive(sessionId)) {
      const projectRoot =
        host.getSessionProjectRoot(sessionId) ??
        requestedCwd ??
        host.getPrimaryDirectory();
      const applyLiveRename = async () => {
        await host.setSessionTitle(sessionId, rawTitle);
        try {
          await host.renameSession(projectRoot, sessionId, rawTitle);
        } catch (error) {
          // A newly opened live session may not have flushed its transcript
          // file yet; topicState is already updated in memory.
          if (!isSessionNotFoundError(error)) throw error;
        }
      };
      if (host.markManualTitle) {
        await host.markManualTitle(sessionId, applyLiveRename);
      } else {
        await applyLiveRename();
      }
      return { success: true };
    }

    const projectDir = requestedCwd ?? host.getPrimaryDirectory();
    try {
      const applyOfflineRename = async () => {
        await host.renameSession(projectDir, sessionId, rawTitle);
      };
      if (host.markManualTitle) {
        await host.markManualTitle(sessionId, applyOfflineRename);
      } else {
        await applyOfflineRename();
      }
      return { success: true };
    } catch (error) {
      if (isSessionNotFoundError(error)) {
        return { success: false };
      }
      throw error;
    }
  };

  // Omit historyBeforeRewind: the Harness kernel does not produce legacy
  // Gemini Content[] history, and leaving the optional field absent keeps
  // existing VS Code clients from attempting a rollback via
  // restoreSessionHistory (which intentionally returns -32601).
  const handleRewindSession: VscodeDirectExtHandler = async (params) => {
    const result = await host.rewindSession(
      params as unknown as SessionRewindParams,
    );
    return { ...result, success: true };
  };

  const handleGetAccountInfo: VscodeDirectExtHandler = async (params) => {
    const rawSessionId = params['sessionId'];
    if (
      rawSessionId !== undefined &&
      rawSessionId !== null &&
      typeof rawSessionId !== 'string'
    ) {
      throw RequestError.invalidParams(undefined, 'Invalid sessionId');
    }
    const requestedSessionId =
      typeof rawSessionId === 'string' && rawSessionId.trim().length > 0
        ? normalizeSessionId(rawSessionId.trim())
        : undefined;

    let config: AccountInfoConfig | undefined = requestedSessionId
      ? host.getSessionConfig(requestedSessionId)
      : undefined;
    if (!config) {
      for (const id of host.getActiveSessionIds()) {
        const candidate = host.getSessionConfig(id);
        if (candidate) {
          config = candidate;
          break;
        }
      }
    }

    if (!config) {
      return {
        authType: null,
        model: null,
        baseUrl: null,
        apiKeyEnvKey: null,
      };
    }

    const workspaceCwd =
      config.getWorkingDir?.() ??
      config.getTargetDir?.() ??
      host.getPrimaryDirectory();

    const [models, customProviders] = await Promise.all([
      config.getModelProviderManager?.()?.listModels
        ? config
            .getModelProviderManager()!
            .listModels()
            .catch(() => [] as Model[])
        : Promise.resolve([] as Model[]),
      config.getCustomProviderManager?.()?.list
        ? config
            .getCustomProviderManager()!
            .list()
            .catch(() => [] as AccountCustomProviderInfo[])
        : Promise.resolve([] as AccountCustomProviderInfo[]),
    ]);

    const settingsRoot = readSettingsRoot(config as SessionContextConfig);
    const includeWorkspace = host.isTrusted?.(workspaceCwd) ?? false;
    const rawSettings =
      host.readRawSettings?.(workspaceCwd) ??
      readOriginalSettingsFromConfig(config, includeWorkspace) ??
      readRawSettingsFromDisk(workspaceCwd, includeWorkspace) ??
      settingsRoot;

    const effectiveSettingsRoot =
      settingsRoot && isRecord(settingsRoot['modelProviders'])
        ? settingsRoot
        : rawSettings && isRecord(rawSettings['modelProviders'])
          ? mergeRawSettings(rawSettings, settingsRoot)
          : (settingsRoot ?? rawSettings);

    const contentGenerator = config.getContentGeneratorConfig?.();
    const activeModel = (config.getModel?.() ?? '').trim() || null;

    const enabledModels = models.filter((entry) => entry.enabled !== false);
    const matchedModel = activeModel
      ? findMatchingModel(enabledModels, activeModel)
      : undefined;

    const split = activeModel ? splitModelKey(activeModel) : undefined;
    const customById = new Map<string, AccountCustomProviderInfo>(
      customProviders.map((provider) => [provider.providerId, provider]),
    );

    let providerId = matchedModel?.source ?? split?.providerId;
    let customProvider = providerId ? customById.get(providerId) : undefined;
    if (!customProvider && activeModel) {
      customProvider = customProviders.find(
        (provider) =>
          provider.providerId === activeModel ||
          provider.defaultModelId === activeModel ||
          provider.models?.some((m) => m.id === activeModel),
      );
      if (customProvider && !providerId) {
        providerId = customProvider.providerId;
      }
    }

    const baseModelId = activeModel
      ? providerId
        ? stripProviderPrefix(matchedModel?.key ?? activeModel, providerId)
        : (split?.baseModelId ?? activeModel)
      : undefined;

    const legacyChannels = buildLegacyChannelIdentityLookup(
      effectiveSettingsRoot,
    );
    const legacyChannel =
      providerId && baseModelId
        ? legacyChannels.get(`${providerId}\0${baseModelId}`)
        : undefined;

    const rawAuthFromGenerator =
      typeof contentGenerator?.authType === 'string' &&
      contentGenerator.authType.trim().length > 0
        ? contentGenerator.authType.trim()
        : undefined;
    const securityAuth =
      isRecord(effectiveSettingsRoot?.['security']) &&
      isRecord(effectiveSettingsRoot['security']['auth'])
        ? effectiveSettingsRoot['security']['auth']
        : undefined;
    const rawSelectedAuthType =
      typeof securityAuth?.['selectedType'] === 'string' &&
      securityAuth['selectedType'].trim().length > 0
        ? securityAuth['selectedType'].trim()
        : undefined;

    const authType =
      resolveModelAuthType(
        providerId,
        customProvider,
        legacyChannel,
        effectiveSettingsRoot,
      ) ??
      rawAuthFromGenerator ??
      rawSelectedAuthType ??
      null;

    const isSubscription = authType === QWEN_SUBSCRIPTION_PROVIDER_ID;
    const rawGeneratorBaseUrl =
      typeof contentGenerator?.baseUrl === 'string' &&
      contentGenerator.baseUrl.trim().length > 0
        ? contentGenerator.baseUrl.trim()
        : undefined;
    const modelBaseUrl = isSubscription
      ? QWEN_SUBSCRIPTION_BASE_URL
      : customProvider?.baseUrl?.trim() ||
        legacyChannel?.declaredBaseUrl?.trim() ||
        undefined;
    const registryBaseUrl = modelBaseUrl ?? rawGeneratorBaseUrl;
    const resolvedBaseUrl = authType
      ? resolveEffectiveChannelBaseUrl(
          authType,
          registryBaseUrl,
          '',
          effectiveSettingsRoot,
        ).trim()
      : (registryBaseUrl ?? '');
    const baseUrl =
      resolvedBaseUrl.length > 0
        ? sanitizeProviderBaseUrl(resolvedBaseUrl)
        : null;

    const apiKeyEnvKey = resolveApiKeyEnvKey(
      authType,
      providerId,
      baseModelId,
      rawSettings,
    );

    return {
      authType,
      model: activeModel,
      baseUrl,
      apiKeyEnvKey,
    };
  };

  return [
    [VSCODE_DIRECT_EXT_METHODS.deleteSession, handleDeleteSession],
    [VSCODE_DIRECT_EXT_METHODS.renameSession, handleRenameSession],
    [VSCODE_DIRECT_EXT_METHODS.rewindSession, handleRewindSession],
    [VSCODE_DIRECT_EXT_METHODS.getAccountInfo, handleGetAccountInfo],
  ];
}
