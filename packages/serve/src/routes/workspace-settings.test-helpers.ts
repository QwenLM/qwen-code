/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { vi } from 'vitest';
import {
  registerWorkspaceQualifiedSettingsRoutes,
  registerWorkspaceSettingsRoutes,
} from './workspace-settings.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTINGS,
} from '@qwen-code/settings/config/settingsUtils.js';

export function makeApp(
  overrides: {
    captureGenerationAssertion?: () => (() => void) | undefined;
    afterPersist?: (
      workspace: string,
      scope: SettingScope,
      key: string,
      value: unknown,
    ) => void;
    imageSyncStatus?: 'applied' | 'deferred' | 'failed';
    isWorkspaceTrusted?: () => boolean;
    policyEnvAvailable?: () => boolean;
    clientId?: string;
    mutate?: (opts?: { strict?: boolean }) => express.RequestHandler;
    onArrive?: (method: string, path: string) => void;
    userSettings?: Record<string, unknown>;
    workspaceSettings?: Record<string, unknown>;
    workspaceRegistry?: unknown;
    generatedUiRuntimes?: (userScope: boolean) => ReadonlyArray<{
      bridge: {
        sessionCount: number;
        invokeWorkspaceCommand: <T>() => Promise<T>;
      };
      workspaceCwd: string;
    }>;
  } = {},
) {
  const app = express();
  app.use(express.json());

  // The route derives the live Session Workflow value from the post-write
  // merged settings, so tests that exercise it seed the scopes `loadSettings`
  // should report. Only applied when seeded, so tests that install their own
  // `loadSettings` mock after makeApp() keep control of it.
  if (overrides.userSettings || overrides.workspaceSettings) {
    const user = structuredClone(overrides.userSettings ?? {});
    const workspace = structuredClone(overrides.workspaceSettings ?? {});
    // Mirror the real merge: a workspace value for a restricted key — either
    // list — is stripped before merging, though the raw workspace scope is
    // still reported under `workspace`.
    const mergeableWorkspace = structuredClone(workspace);
    for (const key of WORKSPACE_RESTRICTED_ROOT_SETTINGS) {
      delete (mergeableWorkspace as Record<string, unknown>)[key];
    }
    for (const { section, key } of WORKSPACE_RESTRICTED_SETTINGS) {
      const sectionValue = mergeableWorkspace[section];
      if (sectionValue && typeof sectionValue === 'object')
        delete (sectionValue as Record<string, unknown>)[key];
    }
    // Mirror the real precedence (workspace over user), merging one level deep
    // so sibling keys under `experimental` are not lost.
    const merged: Record<string, unknown> = { ...user };
    for (const [key, value] of Object.entries(mergeableWorkspace)) {
      const base = merged[key];
      merged[key] =
        base &&
        typeof base === 'object' &&
        !Array.isArray(base) &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value)
          ? { ...(base as object), ...(value as object) }
          : value;
    }
    vi.mocked(loadSettings).mockReturnValue({
      merged,
      user: { settings: user },
      workspace: { settings: workspace },
      forScope: vi.fn((scope: SettingScope) => ({
        settings:
          scope === SettingScope.User
            ? user
            : scope === SettingScope.Workspace
              ? workspace
              : {},
      })),
    } as never);
  }

  const persistSetting = vi.fn(
    async (
      workspace: string,
      scope: SettingScope,
      key: string,
      value: unknown,
    ) => {
      overrides.afterPersist?.(workspace, scope, key, value);
    },
  );
  const persistSettings = vi.fn(
    async (
      workspace: string,
      requestedWrites:
        | Array<{ scope: SettingScope; key: string; value: unknown }>
        | ((
            settings: ReturnType<typeof loadSettings>,
          ) => Array<{ scope: SettingScope; key: string; value: unknown }>),
      _assertGenerationOpen?: () => void,
    ) => {
      const writes =
        typeof requestedWrites === 'function'
          ? requestedWrites(
              loadSettings(workspace, {
                skipLoadEnvironment: true,
              } as never),
            )
          : requestedWrites;
      for (const write of writes) {
        overrides.afterPersist?.(
          workspace,
          write.scope,
          write.key,
          write.value,
        );
      }
    },
  );
  const syncAuxModel = vi
    .fn()
    .mockResolvedValue({ status: overrides.imageSyncStatus ?? 'applied' });
  const updateSessionWorkflow = vi.fn().mockResolvedValue(undefined);
  const broadcastSettingsChanged = vi.fn();
  const updateSiblingSessionWorkflows = vi.fn().mockResolvedValue(undefined);
  const setUserLanguage = vi.fn(
    async (params: { language: string; syncOutputLanguage: boolean }) => ({
      language: params.language,
      sessions: 0,
      failed: 0,
    }),
  );
  const publishWorkspaceEvent = vi.fn();
  const primaryRuntime = {
    workspaceCwd: '/workspace',
    trusted: overrides.isWorkspaceTrusted?.() ?? true,
    generationGuard: undefined,
    bridge: { setUserLanguage, publishWorkspaceEvent },
  };
  const workspaceRegistry = overrides.workspaceRegistry ?? {
    primary: primaryRuntime,
    list: () => [primaryRuntime],
  };

  const strictMutateHits: string[] = [];
  const baseMutate =
    overrides.mutate ??
    vi.fn(
      (opts?: { strict?: boolean }) =>
        (
          req: express.Request,
          _res: express.Response,
          next: express.NextFunction,
        ) => {
          if (opts?.strict) {
            strictMutateHits.push(`${req.method} ${req.path}`);
          }
          next();
        },
    );
  // Wrap whichever mutate handler is active so custom mutate overrides still
  // fire onArrive, while keeping the returned `mutate` a Vitest spy.
  const mutate = vi.fn((opts?: { strict?: boolean }) => {
    const inner = baseMutate(opts);
    return (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      overrides.onArrive?.(req.method, req.path);
      // Express 5 forwards a rejected handler promise to next(err), so the
      // wrapper has to hand the inner handler's return value back to the router.
      return inner(req, res, next);
    };
  });

  registerWorkspaceSettingsRoutes(app, {
    boundWorkspace: '/workspace',
    env: {},
    isWorkspaceTrusted: overrides.isWorkspaceTrusted,
    policyEnvAvailable: overrides.policyEnvAvailable,
    workspaceRegistry: workspaceRegistry as never,
    mutate,
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSetting,
    persistSettings,
    syncAuxModel,
    updateSessionWorkflow,
    updateSiblingSessionWorkflows,
    broadcastSettingsChanged,
    parseAndValidateClientId: () => overrides.clientId,
    captureGenerationAssertion: overrides.captureGenerationAssertion,
    generatedUiRuntimes: overrides.generatedUiRuntimes,
    includeLiveVoice: true,
  });

  return {
    app,
    mutate,
    strictMutateHits,
    persistSetting,
    persistSettings,
    syncAuxModel,
    updateSessionWorkflow,
    updateSiblingSessionWorkflows,
    broadcastSettingsChanged,
    setUserLanguage,
    publishWorkspaceEvent,
    workspaceRegistry,
  };
}

/** Minimal registry for the workspace-qualified routes. */
export function makeQualifiedApp(
  overrides: {
    ssh?: boolean;
    sibling?: 'none' | 'local' | 'idle-local' | 'ssh';
    trusted?: boolean;
    workspaceCwd?: string;
    onArrive?: (method: string, path: string) => void;
    effectiveEnv?: NodeJS.ProcessEnv;
    invokeWorkspaceCommand?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>;
    generationGuard?: { assertOpen: () => void };
  } = {},
) {
  const app = express();
  app.use(express.json());
  const reloadModelProviders = vi.fn().mockResolvedValue({ status: 'applied' });
  const persistSetting = vi.fn(async () => {});
  const persistSettings = vi.fn().mockResolvedValue(undefined);
  const invokeWorkspaceCommand =
    overrides.invokeWorkspaceCommand ?? vi.fn().mockResolvedValue(undefined);
  const publishWorkspaceEvent = vi.fn();
  const invalidateServeFeaturesCache = vi.fn();
  const setUserLanguage = vi.fn(
    async (params: { language: string; syncOutputLanguage: boolean }) => ({
      language: params.language,
      sessions: 0,
      failed: 0,
    }),
  );
  const entryFor = (
    workspaceCwd: string,
    ssh: boolean,
    sessionCount = 1,
    primary = false,
  ) => ({
    state: 'active',
    current: {
      runtime: {
        primary,
        trusted: overrides.trusted ?? true,
        env: { effectiveEnv: overrides.effectiveEnv ?? {} },
        workspaceCwd,
        routeFileSystemFactory: ssh
          ? {
              sshWorkspace: { host: 'host', directory: '/srv/project' },
            }
          : {},
        bridge: {
          sessionCount,
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
          setUserLanguage,
        },
        workspaceService: { reloadModelProviders },
        generationGuard: overrides.generationGuard,
      },
    },
  });
  const primary = entryFor(
    overrides.workspaceCwd ?? '/workspace',
    overrides.ssh === true,
    1,
    true,
  );
  const secondary =
    overrides.sibling === 'none'
      ? undefined
      : entryFor(
          '/selected-workspace',
          overrides.sibling === 'ssh',
          overrides.sibling === 'idle-local' ? 0 : 1,
          false,
        );
  const registry = {
    getEntryByWorkspaceId: (selector: string) =>
      selector === 'primary'
        ? primary
        : selector === 'secondary'
          ? secondary
          : undefined,
    listAll: () =>
      [primary, ...(secondary ? [secondary] : [])].map(
        (entry) => entry.current.runtime,
      ),
  };

  const strictMutateHits: string[] = [];
  registerWorkspaceQualifiedSettingsRoutes(app, {
    mutate: (opts) => (req, _res, next) => {
      overrides.onArrive?.(req.method, req.path);
      if (opts?.strict) {
        strictMutateHits.push(`${req.method} ${req.path}`);
      }
      next();
    },
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSetting,
    persistSettings,
    workspaceRegistry: registry as unknown as Parameters<
      typeof registerWorkspaceQualifiedSettingsRoutes
    >[1]['workspaceRegistry'],
    invalidateServeFeaturesCache,
  });

  return {
    app,
    strictMutateHits,
    reloadModelProviders,
    persistSetting,
    persistSettings,
    invokeWorkspaceCommand,
    publishWorkspaceEvent,
    setUserLanguage,
    invalidateServeFeaturesCache,
  };
}
