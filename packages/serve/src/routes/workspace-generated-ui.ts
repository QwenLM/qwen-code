/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Application, RequestHandler } from 'express';
import {
  BUNDLED_GENERATED_UI_SERVER as server,
  BUNDLED_GENERATED_UI_TOOL as tool,
} from '@qwen-code/qwen-code-core/config/generated-ui.js';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { ExtensionStore } from '@qwen-code/qwen-code-core/extension/extension-store.js';
import {
  isMcpServerExcluded,
  matchesAnyServerPattern,
} from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import {
  openNoFollowWithParentIdentity,
  readRangeAsync,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import { normalizeMcpToolName } from '@qwen-code/qwen-code-core/utils/tool-name-utils.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import {
  readEnvironmentVariable,
  resolveConfigPathLite,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  createPrimaryRuntimeCredentialGate,
  requestHasOperatorAuthority,
} from '../auth.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import {
  generateUsageView,
  usageModel,
  usageRequest,
} from '../generated-ui-usage.js';
import { CompletionError } from '../inbox/conversation-model.js';
import type { ServeAppLifecycleController } from '../serve-app-lifecycle.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import {
  isGeneratedUiRuntimeEnvironmentAllowed,
  isGeneratedUiSettingEnabled,
  resolveGeneratedUiAssets,
} from '../support/config/generated-ui-settings.js';
import { loadProjectMcpServers } from '../support/config/mcpJson.js';
import { normalizeDisabledToolList } from '../support/config/normalizeDisabledTools.js';
import {
  getActiveWorkspaceRuntime,
  type WorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  sendWorkspaceMismatch,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';

const POLICY_HEARTBEAT_MS = 25_000;
const POLICY_RECHECK_MS = 1_000;
const extensionManagers = new WeakMap<
  WorkspaceRuntime,
  {
    root: string;
    manager: ExtensionManager;
    mcpFingerprint?: string;
    refreshing?: Promise<void>;
  }
>();

function isUnreadableTraversalError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

async function addMcpFileFingerprint(
  file: string,
  parts: string[],
): Promise<void> {
  try {
    const info = await stat(file);
    parts.push(
      `${file}:${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}`,
    );
  } catch (error) {
    if (isUnreadableTraversalError(error)) return;
    throw error;
  }
}

async function walkExtensionMcpFiles(
  directory: string,
  depth: number,
  parts: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isUnreadableTraversalError(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    let file = entry.isFile();
    let directoryEntry = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      let info;
      try {
        info = await stat(path);
      } catch (error) {
        if (isUnreadableTraversalError(error)) continue;
        throw error;
      }
      file = info.isFile();
      directoryEntry = info.isDirectory();
    }
    if (file && (entry.name === 'mcp.json' || entry.name === '.mcp.json')) {
      await addMcpFileFingerprint(path, parts);
      continue;
    }
    if (file && entry.name === '.qwen-extension-install.json') {
      try {
        const metadata = JSON.parse(await readFile(path, 'utf8')) as {
          type?: unknown;
          source?: unknown;
        };
        if (
          metadata.type === 'link' &&
          typeof metadata.source === 'string' &&
          metadata.source.length > 0
        ) {
          const source = resolve(dirname(path), metadata.source);
          await addMcpFileFingerprint(join(source, 'mcp.json'), parts);
          await addMcpFileFingerprint(join(source, '.mcp.json'), parts);
        }
      } catch {
        // Unreadable link metadata is handled by the extension manager.
      }
      continue;
    }
    if (depth < 2 && directoryEntry) {
      await walkExtensionMcpFiles(path, depth + 1, parts);
    }
  }
}

async function extensionMcpFingerprint(root: string): Promise<string> {
  const parts: string[] = [];
  await walkExtensionMcpFiles(join(root, 'extensions'), 0, parts);
  await walkExtensionMcpFiles(join(root, 'extension-versions'), 0, parts);
  return parts.sort().join('|');
}

async function refreshExtensionManager(cached: {
  root: string;
  manager: ExtensionManager;
  mcpFingerprint?: string;
  refreshing?: Promise<void>;
}): Promise<void> {
  if (cached.refreshing) return cached.refreshing;
  const task = (async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await extensionMcpFingerprint(cached.root);
      const needsRefresh =
        cached.mcpFingerprint === undefined || before !== cached.mcpFingerprint;
      const refreshed = await cached.manager.refreshCacheIfSourcesChanged();
      if (needsRefresh && !refreshed) {
        await cached.manager.refreshCache();
      }
      const after = await extensionMcpFingerprint(cached.root);
      if (after === before) {
        cached.mcpFingerprint = before;
        return;
      }
      cached.mcpFingerprint = undefined;
    }
    throw new Error('Extension provider policy changed during refresh');
  })();
  cached.refreshing = task;
  try {
    await task;
  } finally {
    if (cached.refreshing === task) cached.refreshing = undefined;
  }
}

async function hasInstalledExtensions(root: string): Promise<boolean> {
  for (const directory of [
    join(root, 'extensions'),
    join(root, 'extension-versions'),
  ]) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isUnreadableTraversalError(error)) continue;
      throw error;
    }
    if (
      entries.some((entry) => entry.isDirectory() || entry.isSymbolicLink())
    ) {
      return true;
    }
  }
  return false;
}

async function hasExtensionProviderConflict(
  runtime: WorkspaceRuntime,
  environment: Readonly<NodeJS.ProcessEnv>,
): Promise<boolean> {
  const configuredHome = readEnvironmentVariable(environment, 'QWEN_HOME');
  const root = configuredHome
    ? resolveConfigPathLite(configuredHome)
    : join(homedir() || tmpdir(), '.qwen');
  let cached = extensionManagers.get(runtime);
  if (cached?.root !== root) {
    if (!(await hasInstalledExtensions(root))) return false;
    const extensionStore = new ExtensionStore({
      extensionsDir: join(root, 'extensions'),
      versionsDir: join(root, 'extension-versions'),
      storeDir: join(root, 'extension-store'),
    });
    cached = {
      root,
      manager: new ExtensionManager({
        workspaceDir: runtime.workspaceCwd,
        isWorkspaceTrusted: true,
        extensionStore,
      }),
    };
    extensionManagers.set(runtime, cached);
  }
  await refreshExtensionManager(cached);
  return cached.manager
    .getLoadedExtensions()
    .some(
      (extension) =>
        extension.isActive &&
        cached.manager.getRuntimeMcpServers(extension)?.[server] !== undefined,
    );
}

async function allowed(
  runtime: WorkspaceRuntime,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): Promise<boolean> {
  const environment =
    runtime.env.effectiveEnv ??
    (runtime.env.mode === 'parent-process' ? daemonEnv : undefined);
  if (
    !environment ||
    !isGeneratedUiRuntimeEnvironmentAllowed(
      environment,
      runtime.env.envFileReadFailed,
    )
  )
    return false;
  const { merged } = readSettingsSnapshot(runtime.workspaceCwd, {
    environment,
    workspaceTrusted: true,
  });
  const project = loadProjectMcpServers(runtime.workspaceCwd, { strict: true });
  const { allowed: allowlist, excluded } = merged.mcp ?? {};
  const qualified = `mcp__${server}__${tool}`;
  if (
    !isGeneratedUiSettingEnabled(merged.experimental?.generatedUi) ||
    merged.tools?.executionSandbox ||
    merged.tools?.sandbox ||
    merged.mcpServers?.[server] ||
    project.errors.length ||
    project.servers[server] ||
    (allowlist !== undefined && !matchesAnyServerPattern(server, allowlist)) ||
    isMcpServerExcluded(server, excluded) ||
    normalizeDisabledToolList(merged.tools?.disabled).some(
      (name) =>
        name === tool ||
        name === qualified ||
        normalizeMcpToolName(name) === qualified,
    )
  )
    return false;
  return !(await hasExtensionProviderConflict(runtime, environment));
}

async function readAppHtml() {
  try {
    const { assetsDir } = resolveGeneratedUiAssets();
    if ((await realpath(assetsDir)) !== assetsDir) return;
    const handle = await openNoFollowWithParentIdentity(
      join(assetsDir, 'app.html'),
      { nonBlocking: true },
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) return;
      const buffer = Buffer.alloc(stat.size + 1);
      if (
        (await readRangeAsync(handle, buffer, buffer.length, 0)) !== stat.size
      )
        return;
      return new TextDecoder('utf-8', { fatal: true }).decode(
        buffer.subarray(0, stat.size),
      );
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
}

export function registerWorkspaceGeneratedUi(
  app: Application,
  {
    workspaceRegistry,
    trustedLoopbackMode,
    daemonEnv,
    modelEnv,
    strictGate,
    runtimeToken,
    subscribePolicyChange,
    sseAdmissionCaps,
    serveAppLifecycle,
  }: {
    workspaceRegistry: WorkspaceRegistry;
    trustedLoopbackMode: boolean;
    daemonEnv: Readonly<NodeJS.ProcessEnv>;
    modelEnv: Readonly<NodeJS.ProcessEnv>;
    strictGate: RequestHandler;
    runtimeToken?: string;
    subscribePolicyChange?: (listener: () => void) => () => void;
    sseAdmissionCaps?: SseAdmissionCaps;
    serveAppLifecycle?: Pick<ServeAppLifecycleController, 'addAppDrain'>;
  },
) {
  const primary = createPrimaryRuntimeCredentialGate(runtimeToken);
  const busy = new Set<string>();
  const activeStreams = new Set<() => void>();
  // Only share the periodic filesystem scan. Explicit authorization checks
  // and change notifications must always observe the latest settings.
  const polls = new Map<
    WorkspaceGenerationGuard,
    {
      timer: NodeJS.Timeout;
      listeners: Set<() => void>;
    }
  >();
  function watchExternalChanges(
    guard: WorkspaceGenerationGuard,
    check: () => Promise<boolean>,
    revoke: () => void,
  ) {
    let poll = polls.get(guard);
    if (!poll) {
      const listeners = new Set<() => void>();
      let checking = false;
      const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        const watching = [...listeners];
        const ok = await check().catch(() => false);
        checking = false;
        if (!ok) {
          for (const notify of watching) {
            if (listeners.has(notify)) notify();
          }
        }
      }, POLICY_RECHECK_MS);
      timer.unref();
      poll = { timer, listeners };
      polls.set(guard, poll);
    }
    poll.listeners.add(revoke);
    return () => {
      poll.listeners.delete(revoke);
      if (!poll.listeners.size) {
        clearInterval(poll.timer);
        polls.delete(guard);
      }
    };
  }
  serveAppLifecycle?.addAppDrain(async () => {
    for (const closeStream of [...activeStreams]) {
      closeStream();
    }
  });

  const handle: RequestHandler = async (req, res) => {
    // The client can leave while the router's first dynamic import is pending.
    if (res.destroyed || res.writableEnded) return;
    res.set('Cache-Control', 'no-store');
    if (!requestHasOperatorAuthority(req, trustedLoopbackMode)) {
      res.status(403).json({ code: 'operator_required' });
      return;
    }
    const workspaceId = req.params['workspace'];
    const entry = workspaceRegistry.getEntryByWorkspaceId(workspaceId);
    if (!entry) return sendWorkspaceMismatch(res, workspaceRegistry);
    const runtime = getActiveWorkspaceRuntime(entry);
    if (!runtime) return sendWorkspaceRuntimeUnavailable(res, entry);
    const guard = entry.current?.guard;
    const workspaceGeneration = guard?.id;
    if (
      !guard ||
      !workspaceGeneration ||
      req.query['workspaceGeneration'] !== workspaceGeneration
    ) {
      res.status(409).json({ code: 'workspace_generation_changed' });
      return;
    }
    if (
      !runtime.trusted ||
      entry.internal ||
      runtime.routeFileSystemFactory.sshWorkspace ||
      (runtime.provenance && runtime.provenance !== 'existing')
    ) {
      res.status(403).json({ code: 'generated_ui_unavailable' });
      return;
    }
    const isRuntimeCurrent = () =>
      workspaceRegistry.getEntryByWorkspaceId(workspaceId) === entry &&
      getActiveWorkspaceRuntime(entry) === runtime &&
      entry.current?.guard.id === workspaceGeneration;
    let revoked = false;
    const policyAllows = async () => {
      if (!isRuntimeCurrent() || !runtime.trusted) return false;
      const ok = await allowed(runtime, daemonEnv);
      return ok && isRuntimeCurrent() && runtime.trusted;
    };
    const authorized = async () => {
      if (res.destroyed || res.writableEnded) return false;
      if (!isRuntimeCurrent()) {
        res.status(409).json({ code: 'workspace_generation_changed' });
        return false;
      }
      const allowedNow =
        !revoked && runtime.trusted ? await allowed(runtime, daemonEnv) : false;
      if (res.destroyed || res.writableEnded) return false;
      if (!isRuntimeCurrent()) {
        res.status(409).json({ code: 'workspace_generation_changed' });
        return false;
      }
      if (revoked || !runtime.trusted || !allowedNow) {
        res.status(403).json({ code: 'generated_ui_unavailable' });
        return false;
      }
      return true;
    };
    const isEvents = /\/events\/?$/i.test(req.path);
    let unsubscribeEarly: (() => void) | undefined;
    try {
      if (isEvents) {
        if (req.method !== 'GET') {
          res.status(405).end();
          return;
        }
        const earlyChecks: Array<Promise<void>> = [];
        unsubscribeEarly = subscribePolicyChange?.(() => {
          earlyChecks.push(
            policyAllows().then(
              (ok) => {
                if (!ok) revoked = true;
              },
              () => {
                revoked = true;
              },
            ),
          );
        });
        if (!(await authorized())) {
          unsubscribeEarly?.();
          return;
        }
        if (res.destroyed || res.writableEnded) {
          unsubscribeEarly?.();
          return;
        }
        if (
          !checkSseAdmission({
            surface: 'restEvents',
            req,
            res,
            caps: sseAdmissionCaps,
            logContext: {
              route: 'GET /workspaces/:workspace/generated-ui/events',
            },
          })
        ) {
          unsubscribeEarly?.();
          return;
        }
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        const releaseSse = countSseStream('restEvents', req, res);
        let closed = false;
        const cleanups: Array<() => void> = [];
        const cleanup = () => {
          if (closed) return;
          closed = true;
          activeStreams.delete(closeStream);
          for (const dispose of cleanups) {
            dispose();
          }
          cleanups.length = 0;
          releaseSse();
        };
        const closeStream = () => {
          cleanup();
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.end();
            } catch {
              // Socket may already be torn down during drain.
            }
          }
        };
        const sendRevoked = () => {
          if (closed) return;
          cleanup();
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.write(
                `event: revoked\ndata: ${JSON.stringify({ code: 'generated_ui_unavailable' })}\n\n`,
              );
              res.end();
            } catch {
              // Client already disconnected.
            }
          }
        };
        const recheck = async () => {
          if (closed) return;
          try {
            if (revoked || !(await policyAllows())) {
              sendRevoked();
            }
          } catch {
            sendRevoked();
          }
        };
        let recheckInFlight = false;
        let recheckAgain = false;
        const scheduleRecheck = () => {
          if (closed) return;
          if (recheckInFlight) {
            recheckAgain = true;
            return;
          }
          recheckInFlight = true;
          void recheck().finally(() => {
            recheckInFlight = false;
            if (recheckAgain && !closed) {
              recheckAgain = false;
              scheduleRecheck();
            }
          });
        };
        activeStreams.add(closeStream);
        res.once('close', cleanup);
        res.once('finish', cleanup);
        const unsubscribePolicy = subscribePolicyChange?.(scheduleRecheck);
        if (unsubscribePolicy) cleanups.push(unsubscribePolicy);
        const unsubscribeGuard = guard?.onClose?.(scheduleRecheck);
        if (unsubscribeGuard) cleanups.push(unsubscribeGuard);
        unsubscribeEarly?.();
        unsubscribeEarly = undefined;
        await Promise.all(earlyChecks);
        if (closed) return;
        // Re-check once subscriptions are attached so a revocation in the gap
        // between initial authorization and listener registration is not lost.
        await recheck();
        if (closed) return;
        try {
          res.flushHeaders();
          res.write(
            `event: ready\ndata: ${JSON.stringify({ workspaceGeneration })}\n\n`,
          );
        } catch {
          cleanup();
          return;
        }
        cleanups.push(watchExternalChanges(guard, policyAllows, sendRevoked));
        const heartbeat = setInterval(() => {
          if (closed || res.writableEnded || res.destroyed) {
            cleanup();
            return;
          }
          try {
            res.write(': keepalive\n\n');
          } catch {
            cleanup();
          }
        }, POLICY_HEARTBEAT_MS);
        heartbeat.unref();
        cleanups.push(() => clearInterval(heartbeat));
        return;
      }
      if (req.method !== 'POST') {
        const appHtml = await readAppHtml();
        if (!(await authorized())) return;
        if (!appHtml) {
          res.status(503).json({ code: 'generated_ui_unavailable' });
          return;
        }
        if (req.method === 'HEAD') res.status(204).end();
        else
          res.json({ version: 1, workspaceId, workspaceGeneration, appHtml });
        return;
      }
      if (!primary(req)) {
        res.status(403).json({ code: 'operator_required' });
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      // The first generation has no live card (and thus no SSE watch) yet.
      const revoke = () => {
        revoked = true;
        cancel();
      };
      const checkPolicy = () => {
        void policyAllows().then((ok) => {
          if (!ok) revoke();
        }, revoke);
      };
      const unsubscribe = subscribePolicyChange?.(checkPolicy);
      const releaseGuard = guard?.onClose?.(revoke);
      let stopWatching: (() => void) | undefined;
      let timer: NodeJS.Timeout | undefined;
      let busyAdded = false;
      try {
        if (!(await authorized())) return;
        if (res.destroyed || res.writableEnded) return;
        if (revoked) {
          res.status(403).json({ code: 'generated_ui_unavailable' });
          return;
        }
        const input = usageRequest.safeParse(req.body);
        if (!input.success) {
          res.status(400).json({ code: 'invalid_usage_request' });
          return;
        }
        if (busy.has(workspaceId)) {
          res.status(429).json({ code: 'usage_analysis_busy' });
          return;
        }
        const route = usageModel(runtime.workspaceCwd, modelEnv);
        if (!route) {
          res.status(409).json({ code: 'usage_model_unconfigured' });
          return;
        }
        busy.add(workspaceId);
        busyAdded = true;
        stopWatching = watchExternalChanges(guard, policyAllows, revoke);
        // A provider can ignore cancellation. Release the workspace slot even
        // if its promise never settles after timeout, revocation or disconnect.
        const stopped = new Promise<undefined>((resolve) => {
          controller.signal.addEventListener(
            'abort',
            () => resolve(undefined),
            {
              once: true,
            },
          );
        });
        timer = setTimeout(cancel, 55_000);
        const result = await Promise.race([
          generateUsageView(route, input.data, controller.signal),
          stopped,
        ]);
        if (res.destroyed || !(await authorized())) return;
        if (controller.signal.aborted)
          res.status(504).json({ code: 'usage_model_timeout' });
        else if (!result) res.status(422).json({ code: 'invalid_usage_view' });
        else res.json(result);
      } catch (error) {
        if (res.destroyed || !(await authorized())) return;
        if (controller.signal.aborted) {
          res.status(504).json({ code: 'usage_model_timeout' });
          return;
        }
        let status = 422;
        if (error instanceof CompletionError) {
          if (error.code === 'rateLimited') status = 429;
          else if (error.code === 'timeout') status = 504;
          else if (error.code === 'unavailable')
            status = error.httpStatus && error.httpStatus < 500 ? 403 : 503;
        }
        res.status(status).json({ code: 'usage_analysis_failed' });
      } finally {
        stopWatching?.();
        if (timer) clearTimeout(timer);
        unsubscribe?.();
        releaseGuard?.();
        res.off('close', cancel);
        if (busyAdded) busy.delete(workspaceId);
      }
    } catch {
      unsubscribeEarly?.();
      res
        .status(req.method === 'POST' ? 403 : 503)
        .json({ code: 'generated_ui_unavailable' });
    }
  };
  app.get('/workspaces/:workspace/generated-ui/runtime', handle);
  app.get('/workspaces/:workspace/generated-ui/events', handle);
  app.post('/workspaces/:workspace/generated-ui/usage', strictGate, handle);
}
