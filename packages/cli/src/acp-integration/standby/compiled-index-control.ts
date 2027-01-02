/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type { CompiledIndexReloadResult } from '@qwen-code/acp-protocol/child/families/extensions.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  CompiledExtensionCatalogError,
  SharedCompiledExtensionCatalog,
  type CompiledExtensionCatalogSnapshot,
  type CompiledExtensionPin,
} from '@qwen-code/qwen-code-core/extension/compiled-extension-catalog.js';
import {
  createDebugLogger,
  type DebugLogger,
} from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../../config/settings.js';
import { detectSystemLanguage } from '../../i18n/index.js';
import type { AcpStandbyBootstrapOptions } from './bootstrap-watchers.js';
import { AcpWorkspaceSessionCache } from '../workspace/workspace-session-cache.js';

const defaultDebugLogger = createDebugLogger('ACP_AGENT');

export interface AcpCompiledIndexRuntime {
  readonly catalog: SharedCompiledExtensionCatalog;
  readonly workspaceSessionCache: AcpWorkspaceSessionCache;
  handleReloadRpc(
    params: Record<string, unknown>,
    latestSettings?: LoadedSettings,
  ): CompiledIndexReloadResult;
}

const runtimeByCache = new WeakMap<
  AcpWorkspaceSessionCache,
  AcpCompiledIndexRuntime
>();

function resolveCatalogLocale(settings: LoadedSettings): string {
  const envLang = process.env['QWEN_CODE_LANG'];
  if (envLang) return envLang;
  const settingsLang = settings.merged.general?.language;
  if (
    typeof settingsLang === 'string' &&
    settingsLang.length > 0 &&
    settingsLang !== 'auto'
  ) {
    return settingsLang;
  }
  return detectSystemLanguage();
}

export function createAcpCompiledIndexRuntime(params: {
  readonly boundWorkspaceCwd: string;
  readonly settings: LoadedSettings;
  readonly compiledIndexPath?: string;
  readonly extensionPins?: readonly CompiledExtensionPin[];
  readonly debugLogger: Pick<DebugLogger, 'warn'>;
  readonly workspaceSessionCache?: AcpWorkspaceSessionCache;
}): AcpCompiledIndexRuntime {
  const catalog = new SharedCompiledExtensionCatalog();
  const workspaceSessionCache =
    params.workspaceSessionCache ?? new AcpWorkspaceSessionCache();
  let currentSettings = params.settings;
  const getLocale = () => resolveCatalogLocale(currentSettings);

  if (params.compiledIndexPath) {
    try {
      catalog.reload(params.compiledIndexPath, { locale: getLocale() });
    } catch (error) {
      params.debugLogger.warn(
        `[ACP] Failed to load compiled extension index "${params.compiledIndexPath}"; falling back to disk scan: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  workspaceSessionCache.configureCompiledExtensionCatalog(
    catalog,
    params.extensionPins,
    params.boundWorkspaceCwd,
    { getLocale },
  );

  let hasPreviousSnapshot = false;
  let previousSnapshot: CompiledExtensionCatalogSnapshot | undefined;

  const runtime: AcpCompiledIndexRuntime = {
    catalog,
    workspaceSessionCache,
    handleReloadRpc(
      rpcParams: Record<string, unknown>,
      latestSettings?: LoadedSettings,
    ): CompiledIndexReloadResult {
      if (latestSettings) {
        currentSettings = latestSettings;
      }
      if (rpcParams['restorePrevious'] !== undefined) {
        if (
          rpcParams['restorePrevious'] !== true ||
          rpcParams['compiledIndexPath'] !== undefined
        ) {
          throw RequestError.invalidParams(
            undefined,
            'restorePrevious must be true and cannot be combined with compiledIndexPath.',
          );
        }
        if (hasPreviousSnapshot) {
          const restored = previousSnapshot;
          catalog.restoreSnapshot(restored);
          previousSnapshot = undefined;
          hasPreviousSnapshot = false;
          workspaceSessionCache.invalidateExtensions();
          return {
            accepted: true,
            restored: true,
            ...(restored !== undefined ? { rev: restored.rev } : {}),
          };
        }
        return { accepted: true, restored: false };
      }
      const rawPath = rpcParams['compiledIndexPath'];
      if (
        typeof rawPath !== 'string' ||
        rawPath.trim().length === 0 ||
        rawPath.includes('\0') ||
        !path.isAbsolute(rawPath)
      ) {
        throw RequestError.invalidParams(
          undefined,
          'compiledIndexPath must be a non-empty absolute path.',
        );
      }
      try {
        const prior = catalog.getSnapshot();
        const snapshot = catalog.reload(rawPath, { locale: getLocale() });
        previousSnapshot = prior;
        hasPreviousSnapshot = true;
        workspaceSessionCache.invalidateExtensions();
        return { accepted: true, rev: snapshot.rev };
      } catch (error) {
        const message =
          error instanceof CompiledExtensionCatalogError
            ? `${error.code}: ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error);
        throw RequestError.invalidParams(undefined, message);
      }
    },
  };
  runtimeByCache.set(workspaceSessionCache, runtime);
  return runtime;
}

export function prepareStandbyCache(
  config: Config,
  settings: LoadedSettings,
  options: AcpStandbyBootstrapOptions | undefined,
  debugLogger: Pick<DebugLogger, 'warn'> = defaultDebugLogger,
): AcpWorkspaceSessionCache | undefined {
  if (
    !options?.compiledIndexPath &&
    !options?.standbyOnlyLightweightBootstrap
  ) {
    return undefined;
  }
  return createAcpCompiledIndexRuntime({
    boundWorkspaceCwd: config.getTargetDir(),
    settings,
    compiledIndexPath: options.compiledIndexPath,
    extensionPins: options.extensionPins,
    debugLogger,
  }).workspaceSessionCache;
}

export function reloadCompiledIndex(
  cache: AcpWorkspaceSessionCache,
  config: Config,
  settings: LoadedSettings,
  params: Record<string, unknown>,
  debugLogger: Pick<DebugLogger, 'warn'> = defaultDebugLogger,
): CompiledIndexReloadResult {
  const runtime =
    runtimeByCache.get(cache) ??
    createAcpCompiledIndexRuntime({
      boundWorkspaceCwd: config.getTargetDir(),
      settings,
      debugLogger,
      workspaceSessionCache: cache,
    });
  return runtime.handleReloadRpc(params, settings);
}
