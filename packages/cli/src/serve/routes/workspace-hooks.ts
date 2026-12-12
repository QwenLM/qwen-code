/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hooks management write routes. The primary surface (`/workspace/hooks*`)
 * may write user or workspace scope; the workspace-qualified surface
 * (`/workspaces/:workspace/hooks*`) may only write that workspace's scope
 * and never falls back to the primary runtime — the same ownership boundary
 * as the sibling settings routes. Every write persists under the daemon
 * settings lock, then best-effort reloads live sessions and publishes a
 * `settings_changed` workspace event so observers refresh.
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { SettingScope } from '../../config/settings.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntimeEnvMetadata,
} from '../workspace-registry.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrites,
} from '../workspace-service/types.js';
import {
  buildHookDeleteWrites,
  buildHooksStateWrites,
  WorkspaceHookConflictError,
  WorkspaceHookNotFoundError,
} from '../workspace-hooks-management.js';

export interface WorkspaceHooksManagementRouteDeps {
  boundWorkspace: string;
  isWorkspaceTrusted: () => boolean;
  primaryBridge: AcpSessionBridge;
  workspaceRegistry: WorkspaceRegistry;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSettings: (
    workspace: string,
    writes: WorkspaceSettingsWrites,
    assertGenerationOpen?: () => void,
    snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
  ) => Promise<void>;
  captureGenerationAssertion: () => (() => void) | undefined;
}

const PRIMARY_SCOPES = new Set(['user', 'workspace']);
const QUALIFIED_SCOPES = new Set(['workspace']);
const MAX_HOOK_KEYS = 1000;

interface HooksWriteTarget {
  workspace: string;
  snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>;
  bridge: AcpSessionBridge;
  assertGenerationOpen: () => void;
  routeLabel: string;
  trusted: boolean;
}

function parseScope(
  body: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  trusted: boolean,
  res: Response,
): SettingScope | null {
  const scope = body['scope'];
  if (typeof scope !== 'string' || !allowed.has(scope)) {
    res.status(400).json({
      error: `scope must be one of: ${[...allowed].join(', ')}`,
      code: 'invalid_scope',
    });
    return null;
  }
  if (scope === 'workspace' && !trusted) {
    sendUntrustedWorkspaceResponse(res);
    return null;
  }
  return scope === 'user' ? SettingScope.User : SettingScope.Workspace;
}

function parseKeyList(
  value: unknown,
  field: string,
  res: Response,
): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > MAX_HOOK_KEYS ||
    value.some((key) => typeof key !== 'string' || key.length === 0)
  ) {
    res.status(400).json({
      error: `${field} must be an array of at most ${MAX_HOOK_KEYS} non-empty hook key strings`,
      code: 'invalid_hook_keys',
    });
    return null;
  }
  return value as string[];
}

type ReloadOutcome = 'reloaded' | 'cold' | 'failed';

/** Best-effort live reload; distinguishes cold runtimes (no live ACP child) from failures. */
async function reloadLiveHooks(
  bridge: AcpSessionBridge,
  workspace: string,
): Promise<ReloadOutcome> {
  try {
    const result = await bridge.invokeWorkspaceCommand<{ reloaded: boolean }>(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: workspace },
    );
    return result?.reloaded === true ? 'reloaded' : 'failed';
  } catch (err) {
    return err instanceof SessionNotFoundError ? 'cold' : 'failed';
  }
}

function publishHooksChanged(
  bridge: AcpSessionBridge,
  scope: string,
  clientId: string | undefined,
): void {
  try {
    bridge.publishWorkspaceEvent({
      type: 'settings_changed',
      data: { key: 'hooks', scope },
      ...(clientId ? { originatorClientId: clientId } : {}),
    });
  } catch (err) {
    writeStderrLine(
      `qwen serve: hooks settings_changed broadcast failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Post-write reload and event, shared by both handlers and both surfaces.
 * A workspace-scope write only changes that workspace's file, so the target
 * bridge is the whole audience. A user-scope write changes the global file
 * every runtime reads, so every non-primary runtime reloads its own sessions
 * and observes the event — each re-derives its OWN effective hook maps,
 * because a workspace file can shadow the user write differently per
 * workspace. A draining or dead sibling must not fail the write.
 */
function resolveRuntimeEnv(
  metadata: WorkspaceRuntimeEnvMetadata | undefined,
): Readonly<NodeJS.ProcessEnv> | undefined {
  if (!metadata || metadata.mode === 'parent-process') {
    return metadata?.effectiveEnv;
  }
  return metadata.effectiveEnv ?? {};
}

async function reloadAndPublish(
  target: HooksWriteTarget,
  scope: SettingScope,
  clientId: string | undefined,
  registry: WorkspaceRegistry,
): Promise<boolean> {
  const scopeLabel = scope === SettingScope.User ? 'user' : 'workspace';
  const primaryOutcome = await reloadLiveHooks(target.bridge, target.workspace);
  publishHooksChanged(target.bridge, scopeLabel, clientId);
  if (scope !== SettingScope.User) return primaryOutcome === 'reloaded';
  const siblings = registry
    .listAll()
    .filter(
      (runtime) =>
        !runtime.primary && !runtime.routeFileSystemFactory?.sshWorkspace,
    );
  const siblingOutcomes = await Promise.all(
    siblings.map(async (runtime) => {
      const outcome = await reloadLiveHooks(
        runtime.bridge,
        runtime.workspaceCwd,
      );
      publishHooksChanged(runtime.bridge, scopeLabel, clientId);
      return outcome;
    }),
  );
  const outcomes = [primaryOutcome, ...siblingOutcomes];
  return outcomes.includes('reloaded') && !outcomes.includes('failed');
}

async function persistOrRespond(
  res: Response,
  target: HooksWriteTarget,
  persist: () => Promise<void>,
): Promise<boolean> {
  try {
    target.assertGenerationOpen();
    await persist();
    // The generation can close while the write is in flight; the sibling
    // settings route re-asserts after persisting for the same reason.
    target.assertGenerationOpen();
    return true;
  } catch (err) {
    const cause =
      err instanceof WorkspaceSettingsPartialPersistError ? err.cause : err;
    if (sendGenerationClosedError(res, cause)) return false;
    if (cause instanceof WorkspaceHookConflictError) {
      res.status(409).json({ error: cause.message, code: cause.code });
      return false;
    }
    if (cause instanceof WorkspaceHookNotFoundError) {
      res.status(404).json({ error: cause.message, code: cause.code });
      return false;
    }
    writeStderrLine(
      `qwen serve: ${target.routeLabel} persist error (workspace=${target.workspace}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to persist hooks change',
      code: 'persist_error',
    });
    return false;
  }
}

export function registerWorkspaceHooksRoutes(
  app: Application,
  deps: WorkspaceHooksManagementRouteDeps,
): void {
  const {
    boundWorkspace,
    primaryBridge,
    workspaceRegistry,
    mutate,
    safeBody,
    persistSettings,
    captureGenerationAssertion,
  } = deps;

  const handleStatePatch = async (
    req: Request,
    res: Response,
    target: HooksWriteTarget,
    allowedScopes: ReadonlySet<string>,
  ): Promise<void> => {
    const body = safeBody(req);
    const scope = parseScope(body, allowedScopes, target.trusted, res);
    if (!scope) return;
    const disableAllHooks = body['disableAllHooks'];
    if (disableAllHooks !== undefined && typeof disableAllHooks !== 'boolean') {
      res.status(400).json({
        error: 'disableAllHooks must be a boolean',
        code: 'invalid_value',
      });
      return;
    }
    const disable = parseKeyList(body['disable'], 'disable', res);
    if (disable === null) return;
    const enable = parseKeyList(body['enable'], 'enable', res);
    if (enable === null) return;
    if (disableAllHooks === undefined && !disable?.length && !enable?.length) {
      res.status(400).json({
        error: 'Provide disableAllHooks, disable, or enable',
        code: 'empty_change',
      });
      return;
    }
    const clientId = parseAndValidateWorkspaceClientId(
      req,
      res,
      scope === SettingScope.User
        ? [
            target.bridge,
            ...workspaceRegistry.listAll().map((runtime) => runtime.bridge),
          ]
        : target.bridge,
    );
    if (clientId === null) return;
    const ok = await persistOrRespond(res, target, () =>
      persistSettings(
        target.workspace,
        (fresh) =>
          buildHooksStateWrites(fresh, {
            scope,
            ...(disableAllHooks !== undefined ? { disableAllHooks } : {}),
            ...(disable ? { disable } : {}),
            ...(enable ? { enable } : {}),
          }),
        target.assertGenerationOpen,
        target.snapshotEnvironment,
      ),
    );
    if (!ok) return;
    const reloaded = await reloadAndPublish(
      target,
      scope,
      clientId,
      workspaceRegistry,
    );
    res.status(200).json({
      scope: scope === SettingScope.User ? 'user' : 'workspace',
      reloaded,
      ...(disableAllHooks !== undefined && !reloaded
        ? { requiresRestart: true }
        : {}),
    });
  };

  const handleDelete = async (
    req: Request,
    res: Response,
    target: HooksWriteTarget,
    allowedScopes: ReadonlySet<string>,
  ): Promise<void> => {
    const body = safeBody(req);
    const scope = parseScope(body, allowedScopes, target.trusted, res);
    if (!scope) return;
    const hookKey = body['hookKey'];
    if (typeof hookKey !== 'string' || hookKey.length === 0) {
      res.status(400).json({
        error: 'hookKey is required and must be a non-empty string',
        code: 'invalid_hook_key',
      });
      return;
    }
    const eventName = body['eventName'];
    if (eventName !== undefined && typeof eventName !== 'string') {
      res.status(400).json({
        error: 'eventName must be a string',
        code: 'invalid_event_name',
      });
      return;
    }
    const clientId = parseAndValidateWorkspaceClientId(
      req,
      res,
      scope === SettingScope.User
        ? [
            target.bridge,
            ...workspaceRegistry.listAll().map((runtime) => runtime.bridge),
          ]
        : target.bridge,
    );
    if (clientId === null) return;
    const ok = await persistOrRespond(res, target, () =>
      persistSettings(
        target.workspace,
        (fresh) => buildHookDeleteWrites(fresh, scope, hookKey, eventName),
        target.assertGenerationOpen,
        target.snapshotEnvironment,
      ),
    );
    if (!ok) return;
    const reloaded = await reloadAndPublish(
      target,
      scope,
      clientId,
      workspaceRegistry,
    );
    res.status(200).json({
      scope: scope === SettingScope.User ? 'user' : 'workspace',
      hookKey,
      reloaded,
    });
  };

  const primaryTarget = (routeLabel: string): HooksWriteTarget => ({
    workspace: boundWorkspace,
    snapshotEnvironment: resolveRuntimeEnv(workspaceRegistry.primary.env),
    trusted: deps.isWorkspaceTrusted(),
    bridge: primaryBridge,
    assertGenerationOpen: captureGenerationAssertion() ?? (() => {}),
    routeLabel,
  });

  app.patch(
    '/workspace/hooks/state',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handleStatePatch(
        req,
        res,
        primaryTarget('PATCH /workspace/hooks/state'),
        PRIMARY_SCOPES,
      );
    },
  );

  app.delete(
    '/workspace/hooks',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handleDelete(
        req,
        res,
        primaryTarget('DELETE /workspace/hooks'),
        PRIMARY_SCOPES,
      );
    },
  );

  const qualifiedTarget = (
    req: Request,
    res: Response,
    routeLabel: string,
  ): HooksWriteTarget | null => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      workspaceRegistry,
      req,
      res,
    );
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return null;
    return {
      workspace: runtime.workspaceCwd,
      snapshotEnvironment: resolveRuntimeEnv(runtime.env),
      trusted: runtime.trusted,
      bridge: runtime.bridge,
      assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
      routeLabel,
    };
  };

  app.patch(
    '/workspaces/:workspace/hooks/state',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const target = qualifiedTarget(
        req,
        res,
        'PATCH /workspaces/:workspace/hooks/state',
      );
      if (!target) return;
      await handleStatePatch(req, res, target, QUALIFIED_SCOPES);
    },
  );

  app.delete(
    '/workspaces/:workspace/hooks',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const target = qualifiedTarget(
        req,
        res,
        'DELETE /workspaces/:workspace/hooks',
      );
      if (!target) return;
      await handleDelete(req, res, target, QUALIFIED_SCOPES);
    },
  );
}
