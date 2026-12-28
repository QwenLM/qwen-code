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
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import { resolveEnvVarsInObjectWithHooks } from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { computeHookKey } from '../support/runtime/hooks-key.js';
import {
  SettingScope,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import { spawnedEnvironmentView } from '@qwen-code/settings/config/storage-paths-lite.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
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
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
  WorkspaceRuntimeEnvMetadata,
} from '../workspace-registry.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrites,
} from '../workspace-service/types.js';
import {
  buildHookDeleteWrites,
  buildHooksStateWrites,
  indexHookPositions,
  WorkspaceHookConflictError,
  WorkspaceHookNotFoundError,
  type RuntimeHookClaims,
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
    const result = (await bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: workspace },
    )) as { reloaded: boolean };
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

/**
 * Expand user-scope disable/enable keys across all registered non-SSH runtimes
 * when the matched raw user hook depends on per-workspace env placeholders
 * (e.g. `http.url`, `prompt.prompt`, or `matcher`), so a user-scope write from
 * a secondary workspace stays truly global across all runtimes.
 *
 * Each runtime's placeholders resolve through the settings loader's own
 * spawned-environment view, so a Windows runtime that looks names up
 * case-insensitively yields the same alias here as in its own registry.
 */
function expandUserScopeKeysAcrossRuntimes(
  fresh: LoadedSettings,
  keys: readonly string[] | undefined,
  runtimes: readonly WorkspaceRuntime[],
): string[] | undefined {
  if (!keys || keys.length === 0 || runtimes.length <= 1) {
    return keys ? [...keys] : undefined;
  }
  const resolvedHooks = fresh.user.settings.hooks as
    | Record<string, unknown>
    | undefined;
  const rawHooks = fresh.user.originalSettings.hooks as
    | Record<string, unknown>
    | undefined;
  if (!resolvedHooks || !rawHooks) return [...keys];
  const positions = indexHookPositions(resolvedHooks);
  const runtimeLayers = new Map<WorkspaceRuntime, Record<string, unknown>>();
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (key: string) => {
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  };
  for (const key of keys) {
    add(key);
    if (positions.get(key) === null) continue;
    let pos = positions.get(key);
    if (!pos) {
      // Locate a secondary-only identity, but only expand one globally unique
      // raw origin: the same key can identify unrelated hooks by environment.
      const origins = new Map<string, true>();
      let origin: ReturnType<ReturnType<typeof indexHookPositions>['get']>;
      let ambiguous = false;
      for (const runtime of runtimes) {
        if (runtime.routeFileSystemFactory?.sshWorkspace) continue;
        let layer = runtimeLayers.get(runtime);
        if (!layer) {
          const env = resolveRuntimeEnv(runtime.env);
          layer = (
            resolveEnvVarsInObjectWithHooks(
              { hooks: rawHooks },
              env !== undefined ? spawnedEnvironmentView(env) : undefined,
              { processEnvFallback: env === undefined },
            ) as { hooks: Record<string, unknown> }
          ).hooks;
          runtimeLayers.set(runtime, layer);
        }
        const candidate = indexHookPositions(layer).get(key);
        if (candidate === null) {
          ambiguous = true;
          break;
        }
        if (!candidate) continue;
        origin = candidate;
        origins.set(
          `${candidate.eventName}:${candidate.definitionIndex}:${candidate.hookIndex}`,
          true,
        );
      }
      if (ambiguous || !origin || origins.size !== 1) continue;
      pos = origin;
    }
    if (!pos) continue;
    const rawDefs = rawHooks[pos.eventName];
    if (!Array.isArray(rawDefs)) continue;
    const rawDef = rawDefs[pos.definitionIndex];
    if (!rawDef || typeof rawDef !== 'object') continue;
    const rawList = (rawDef as Record<string, unknown>)['hooks'];
    if (!Array.isArray(rawList)) continue;
    const rawHook = rawList[pos.hookIndex];
    if (!rawHook || typeof rawHook !== 'object') continue;
    const rawMatcher =
      typeof (rawDef as Record<string, unknown>)['matcher'] === 'string'
        ? ((rawDef as Record<string, unknown>)['matcher'] as string)
        : undefined;
    const wrapper = {
      hooks: {
        [pos.eventName]: [
          {
            ...(rawMatcher !== undefined ? { matcher: rawMatcher } : {}),
            hooks: [rawHook],
          },
        ],
      },
    };
    for (const runtime of runtimes) {
      if (runtime.routeFileSystemFactory?.sshWorkspace) continue;
      const env = resolveRuntimeEnv(runtime.env);
      // Wrap under top-level `hooks` so `resolveCommandHooks: true` activates
      // (preserving commandForDisplay/argsForDisplay) and `matcher` expands
      // identically to `readSettingsSnapshot`.
      const resolvedWrapper = resolveEnvVarsInObjectWithHooks(
        wrapper,
        env !== undefined ? spawnedEnvironmentView(env) : undefined,
        { processEnvFallback: env === undefined },
      ) as {
        hooks?: Record<
          string,
          Array<{ matcher?: unknown; hooks?: Array<Record<string, unknown>> }>
        >;
      };
      const resolvedDef = resolvedWrapper.hooks?.[pos.eventName]?.[0];
      const expanded = resolvedDef?.hooks?.[0];
      const resolvedMatcher =
        typeof resolvedDef?.matcher === 'string'
          ? resolvedDef.matcher
          : undefined;
      if (expanded && typeof expanded['type'] === 'string') {
        const expandedKey = computeHookKey(
          pos.eventName,
          resolvedMatcher,
          expanded as { type: string },
        );
        let layer = runtimeLayers.get(runtime);
        if (!layer) {
          const resolvedLayer = resolveEnvVarsInObjectWithHooks(
            { hooks: rawHooks },
            env !== undefined ? spawnedEnvironmentView(env) : undefined,
            { processEnvFallback: env === undefined },
          ) as { hooks: Record<string, unknown> };
          layer = resolvedLayer.hooks;
          runtimeLayers.set(runtime, layer);
        }
        const candidate = indexHookPositions(layer).get(expandedKey);
        // A newly computed alias is valid only when it still points back to
        // this exact raw origin, never to a sibling with the same hash.
        if (
          candidate === null ||
          !candidate ||
          candidate.eventName !== pos.eventName ||
          candidate.definitionIndex !== pos.definitionIndex ||
          candidate.hookIndex !== pos.hookIndex
        ) {
          continue;
        }
        add(expandedKey);
      }
    }
  }
  return out;
}

/**
 * Hook identities the live runtimes report that this settings write cannot
 * see. Extension hooks exist only in the target runtime's registry, and an
 * untrusted target's project hooks are not loaded into the settings snapshot,
 * so a name/key entry shared with one of them must stay in `hooks.disabled`.
 * A trusted target's project hooks are already indexed from settings, and
 * including them here would block clearing a deleted hook's own entry.
 * A sibling runtime's project hooks live in that workspace's settings, so
 * they are always claims for a user-scope write. User/system rows are excluded
 * because this write's own settings scopes already cover them — including
 * that would block a hook's own entry. Session hooks are not part of the
 * workspace listing. Best-effort: a cold or failing child reports nothing.
 */
async function runtimeHookClaims(
  targetBridge: AcpSessionBridge,
  siblingBridges: readonly AcpSessionBridge[],
  includeTargetProject = false,
): Promise<RuntimeHookClaims> {
  const names = new Set<string>();
  const keys = new Set<string>();
  const collect = async (
    bridge: AcpSessionBridge,
    sources: ReadonlySet<string>,
  ): Promise<void> => {
    if (typeof bridge.queryWorkspaceStatus !== 'function') return;
    try {
      const status = await bridge.queryWorkspaceStatus(
        SERVE_STATUS_EXT_METHODS.workspaceHooks,
        (): {
          hooks?: ReadonlyArray<{
            source?: string;
            hookKey?: string;
            config?: unknown;
          }>;
        } => ({ hooks: [] }),
        {},
      );
      for (const hook of status?.hooks ?? []) {
        if (typeof hook.source !== 'string' || !sources.has(hook.source)) {
          continue;
        }
        if (typeof hook.hookKey === 'string' && hook.hookKey !== '') {
          keys.add(hook.hookKey);
        }
        const config = hook.config;
        if (!config || typeof config !== 'object') continue;
        const name = (config as Record<string, unknown>)['name'];
        if (typeof name === 'string' && name !== '') names.add(name);
      }
    } catch {
      // keep whatever was collected from the other bridges
    }
  };
  const targetSources = new Set(
    includeTargetProject ? ['project', 'extensions'] : ['extensions'],
  );
  const siblingSources = new Set(['project', 'extensions']);
  await collect(targetBridge, targetSources);
  for (const bridge of siblingBridges) {
    await collect(bridge, siblingSources);
  }
  return { names, keys };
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

  const resolvePrimaryEnvironment = (
    body: Record<string, unknown>,
    scope: SettingScope,
    fallbackEnv: Readonly<NodeJS.ProcessEnv> | undefined,
    res: Response,
  ):
    | { ok: true; env: Readonly<NodeJS.ProcessEnv> | undefined }
    | { ok: false } => {
    const rawSelector = body['environmentWorkspace'];
    if (rawSelector === undefined) {
      return {
        ok: true,
        env: fallbackEnv,
      };
    }
    if (typeof rawSelector !== 'string' || rawSelector.trim().length === 0) {
      res.status(400).json({
        error: 'environmentWorkspace must be a non-empty string',
        code: 'workspace_mismatch',
      });
      return { ok: false };
    }
    const selector = rawSelector.trim();
    const matched =
      workspaceRegistry.getByWorkspaceId(selector) ??
      workspaceRegistry.getByWorkspaceCwd(selector);
    if (!matched || matched.routeFileSystemFactory?.sshWorkspace) {
      res.status(400).json({
        error: `Unknown or inactive environmentWorkspace: ${selector}`,
        code: 'workspace_mismatch',
      });
      return { ok: false };
    }
    if (scope !== SettingScope.User && !matched.primary) {
      res.status(400).json({
        error:
          'environmentWorkspace for another workspace is only allowed for scope "user"',
        code: 'invalid_scope',
      });
      return { ok: false };
    }
    return { ok: true, env: resolveRuntimeEnv(matched.env) };
  };

  const handleStatePatch = async (
    req: Request,
    res: Response,
    target: HooksWriteTarget,
    allowedScopes: ReadonlySet<string>,
    isPrimarySurface = false,
  ): Promise<void> => {
    const body = safeBody(req);
    const scope = parseScope(body, allowedScopes, target.trusted, res);
    if (!scope) return;
    let snapshotEnvironment = target.snapshotEnvironment;
    if (isPrimarySurface) {
      const resolved = resolvePrimaryEnvironment(
        body,
        scope,
        target.snapshotEnvironment,
        res,
      );
      if (!resolved.ok) return;
      snapshotEnvironment = resolved.env;
    }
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
    const allRuntimes =
      scope === SettingScope.User ? workspaceRegistry.listAll() : [];
    const claims = enable?.length
      ? await runtimeHookClaims(
          target.bridge,
          allRuntimes
            .map((runtime) => runtime.bridge)
            .filter((bridge) => bridge !== target.bridge),
          !target.trusted,
        )
      : undefined;
    const ok = await persistOrRespond(res, target, () =>
      persistSettings(
        target.workspace,
        (fresh) => {
          const effectiveDisable =
            scope === SettingScope.User
              ? expandUserScopeKeysAcrossRuntimes(fresh, disable, allRuntimes)
              : disable;
          const effectiveEnable =
            scope === SettingScope.User
              ? expandUserScopeKeysAcrossRuntimes(fresh, enable, allRuntimes)
              : enable;
          return buildHooksStateWrites(
            fresh,
            {
              scope,
              ...(disableAllHooks !== undefined ? { disableAllHooks } : {}),
              ...(effectiveDisable ? { disable: effectiveDisable } : {}),
              ...(effectiveEnable ? { enable: effectiveEnable } : {}),
            },
            claims,
          );
        },
        target.assertGenerationOpen,
        snapshotEnvironment,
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
    isPrimarySurface = false,
  ): Promise<void> => {
    const body = safeBody(req);
    const scope = parseScope(body, allowedScopes, target.trusted, res);
    if (!scope) return;
    let snapshotEnvironment = target.snapshotEnvironment;
    if (isPrimarySurface) {
      const resolved = resolvePrimaryEnvironment(
        body,
        scope,
        target.snapshotEnvironment,
        res,
      );
      if (!resolved.ok) return;
      snapshotEnvironment = resolved.env;
    }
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
    const allRuntimes =
      scope === SettingScope.User ? workspaceRegistry.listAll() : [];
    const clientId = parseAndValidateWorkspaceClientId(
      req,
      res,
      scope === SettingScope.User
        ? [target.bridge, ...allRuntimes.map((runtime) => runtime.bridge)]
        : target.bridge,
    );
    if (clientId === null) return;
    const claims = await runtimeHookClaims(
      target.bridge,
      allRuntimes
        .map((runtime) => runtime.bridge)
        .filter((bridge) => bridge !== target.bridge),
      !target.trusted,
    );
    const ok = await persistOrRespond(res, target, () =>
      persistSettings(
        target.workspace,
        (fresh) =>
          buildHookDeleteWrites(
            fresh,
            scope,
            hookKey,
            eventName,
            claims,
            scope === SettingScope.User
              ? expandUserScopeKeysAcrossRuntimes(fresh, [hookKey], allRuntimes)
              : undefined,
          ),
        target.assertGenerationOpen,
        snapshotEnvironment,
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

  const primaryTarget = (
    res: Response,
    routeLabel: string,
  ): HooksWriteTarget | null => {
    const primaryEntry = workspaceRegistry.primaryEntry;
    const primaryRuntime =
      primaryEntry.state === 'active'
        ? primaryEntry.current?.runtime
        : undefined;
    if (!primaryRuntime) {
      sendWorkspaceRuntimeUnavailable(res, primaryEntry);
      return null;
    }
    return {
      workspace: boundWorkspace,
      snapshotEnvironment: resolveRuntimeEnv(primaryRuntime.env),
      trusted: deps.isWorkspaceTrusted(),
      bridge: primaryBridge,
      assertGenerationOpen: captureGenerationAssertion() ?? (() => {}),
      routeLabel,
    };
  };

  app.patch(
    '/workspace/hooks/state',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const target = primaryTarget(res, 'PATCH /workspace/hooks/state');
      if (!target) return;
      await handleStatePatch(req, res, target, PRIMARY_SCOPES, true);
    },
  );

  app.delete(
    '/workspace/hooks',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const target = primaryTarget(res, 'DELETE /workspace/hooks');
      if (!target) return;
      await handleDelete(req, res, target, PRIMARY_SCOPES, true);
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
