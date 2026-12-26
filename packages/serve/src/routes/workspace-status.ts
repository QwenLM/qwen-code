/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import {
  createIdleWorkspaceMcpStatus,
  STATUS_SCHEMA_VERSION,
} from '@qwen-code/acp-bridge/status';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { fallbackOnAcpMethodNotFound } from '../server/acp-method-not-found.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  MAX_SERVER_NAME_LENGTH,
} from '../server/request-helpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  WorkspaceProjectHooksChangedError,
  WorkspaceProjectHooksNotPendingError,
} from '../workspace-service/types.js';
import {
  resolveTrustedRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

const MAX_ACP_PREHEAT_TIMEOUT_MS = 60_000;

interface RegisterWorkspaceStatusRoutesDeps {
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

async function runInCapturedGeneration<T>(
  capture: (() => (() => void) | undefined) | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const assertGenerationOpen = capture?.();
  assertGenerationOpen?.();
  const result = await task();
  assertGenerationOpen?.();
  return result;
}

async function runInRuntimeGeneration<T>(
  runtime: WorkspaceRuntime,
  task: () => Promise<T>,
): Promise<T> {
  runtime.generationGuard?.assertOpen();
  const result = await task();
  runtime.generationGuard?.assertOpen();
  return result;
}

export function registerWorkspaceStatusRoutes(
  app: Application,
  deps: RegisterWorkspaceStatusRoutesDeps,
): void {
  const { boundWorkspace, bridge, workspace, mutate, sendBridgeError } = deps;
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);

  app.get('/workspace/mcp', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/mcp');
      res.status(200).json(
        await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
          fallbackOnAcpMethodNotFound(
            () => workspace.getWorkspaceMcpStatus(ctx),
            () => createIdleWorkspaceMcpStatus(boundWorkspace),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/mcp' });
    }
  });

  app.get('/workspace/mcp/:server/tools', async (req, res) => {
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    try {
      res.status(200).json(
        await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
          fallbackOnAcpMethodNotFound(
            () => bridge.getWorkspaceMcpToolsStatus(serverName),
            () => ({
              v: STATUS_SCHEMA_VERSION,
              workspaceCwd: boundWorkspace,
              serverName,
              initialized: false,
              acpChannelLive: false,
              tools: [],
              errors: [
                {
                  kind: 'mcp_tools' as const,
                  status: 'not_started' as const,
                  hint: 'ACP method not supported by this engine',
                },
              ],
            }),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/mcp/:server/tools' });
    }
  });

  app.get('/workspace/mcp/:server/resources', async (req, res) => {
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    try {
      res.status(200).json(
        await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
          fallbackOnAcpMethodNotFound(
            () => bridge.getWorkspaceMcpResourcesStatus(serverName),
            () => ({
              v: STATUS_SCHEMA_VERSION,
              workspaceCwd: boundWorkspace,
              serverName,
              initialized: false,
              acpChannelLive: false,
              resources: [],
              errors: [
                {
                  kind: 'mcp_resources' as const,
                  status: 'not_started' as const,
                  hint: 'ACP method not supported by this engine',
                },
              ],
            }),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, {
        route: 'GET /workspace/mcp/:server/resources',
      });
    }
  });

  app.get('/workspace/skills', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/skills');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceSkillsStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/skills' });
    }
  });

  app.post('/workspace/acp/preheat', mutate(), async (req, res) => {
    try {
      const ctx = buildWorkspaceCtx('POST /workspace/acp/preheat');
      const timeoutMsRaw = req.query['timeoutMs'];
      const timeoutMs =
        typeof timeoutMsRaw === 'string' && timeoutMsRaw.trim()
          ? Number(timeoutMsRaw)
          : undefined;
      if (
        timeoutMsRaw !== undefined &&
        (timeoutMs === undefined ||
          !Number.isFinite(timeoutMs) ||
          !Number.isInteger(timeoutMs) ||
          timeoutMs <= 0 ||
          timeoutMs > MAX_ACP_PREHEAT_TIMEOUT_MS)
      ) {
        res.status(400).json({
          error: '`timeoutMs` must be a positive integer no greater than 60000',
          code: 'invalid_timeout',
        });
        return;
      }
      res.status(200).json(
        await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
          workspace.preheatAcpChild(ctx, {
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          }),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route: 'POST /workspace/acp/preheat' });
    }
  });

  app.get('/workspace/acp/status', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/acp/status');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceAcpStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/acp/status' });
    }
  });

  app.get('/workspace/tools', async (_req, res) => {
    try {
      res.status(200).json(
        await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
          fallbackOnAcpMethodNotFound(
            () => bridge.getWorkspaceToolsStatus(),
            () => ({
              v: STATUS_SCHEMA_VERSION,
              workspaceCwd: boundWorkspace,
              initialized: true as const,
              acpChannelLive: true,
              tools: [],
            }),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/tools' });
    }
  });

  app.get('/workspace/providers', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/providers');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceProvidersStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/providers' });
    }
  });
}

export function registerWorkspaceQualifiedStatusRoutes(
  app: Application,
  deps: Pick<
    RegisterWorkspaceStatusRoutesDeps,
    'sendBridgeError' | 'mutate'
  > & {
    workspaceRegistry: WorkspaceRegistry;
  },
): void {
  const { workspaceRegistry, sendBridgeError, mutate } = deps;

  // Workspace-qualified twin of POST /workspace/hooks/approve. Uses the
  // runtime's trust as-is: the decision is needed exactly when folder trust
  // has not been granted, so it must not require a trusted runtime.
  app.post(
    '/workspaces/:workspace/hooks/approve',
    mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      const body = req.body as Record<string, unknown> | undefined;
      const decision = body?.['decision'];
      if (decision !== 'approve' && decision !== 'reject') {
        res.status(400).json({
          error: '`decision` must be "approve" or "reject"',
          code: 'invalid_hooks_decision',
        });
        return;
      }
      const hash = body?.['hash'];
      if (hash !== undefined && typeof hash !== 'string') {
        res.status(400).json({
          error: '`hash` must be the hash string from the hooks status',
          code: 'invalid_hooks_hash',
        });
        return;
      }
      const route = 'POST /workspaces/:workspace/hooks/approve';
      try {
        const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
        const result = await runInRuntimeGeneration(runtime, () =>
          runtime.workspaceService.approveProjectHooks(ctx, decision, hash),
        );
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof WorkspaceProjectHooksNotPendingError) {
          res.status(400).json({
            error: err.message,
            code: 'project_hooks_not_pending',
          });
          return;
        }
        if (err instanceof WorkspaceProjectHooksChangedError) {
          res.status(409).json({
            error: err.message,
            code: 'project_hooks_changed',
          });
          return;
        }
        sendBridgeError(res, err, { route });
      }
    },
  );

  app.get('/workspaces/:workspace/mcp', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/mcp';
    const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
    try {
      res.status(200).json(
        await runInRuntimeGeneration(runtime, () =>
          fallbackOnAcpMethodNotFound(
            () => runtime.workspaceService.getWorkspaceMcpStatus(ctx),
            () => createIdleWorkspaceMcpStatus(runtime.workspaceCwd),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/mcp/:server/tools', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    const route = 'GET /workspaces/:workspace/mcp/:server/tools';
    try {
      res.status(200).json(
        await runInRuntimeGeneration(runtime, () =>
          fallbackOnAcpMethodNotFound(
            () => runtime.bridge.getWorkspaceMcpToolsStatus(serverName),
            () => ({
              v: STATUS_SCHEMA_VERSION,
              workspaceCwd: runtime.workspaceCwd,
              serverName,
              initialized: false,
              acpChannelLive: false,
              tools: [],
              errors: [
                {
                  kind: 'mcp_tools' as const,
                  status: 'not_started' as const,
                  hint: 'ACP method not supported by this engine',
                },
              ],
            }),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/mcp/:server/resources', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const serverName = req.params['server'];
    if (!serverName || typeof serverName !== 'string') {
      res.status(400).json({
        error: 'Server name path parameter is required',
        code: 'invalid_server_name',
      });
      return;
    }
    if (serverName.length > MAX_SERVER_NAME_LENGTH) {
      res.status(400).json({
        error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
        code: 'invalid_server_name',
      });
      return;
    }
    const route = 'GET /workspaces/:workspace/mcp/:server/resources';
    try {
      res.status(200).json(
        await runInRuntimeGeneration(runtime, () =>
          fallbackOnAcpMethodNotFound(
            () => runtime.bridge.getWorkspaceMcpResourcesStatus(serverName),
            () => ({
              v: STATUS_SCHEMA_VERSION,
              workspaceCwd: runtime.workspaceCwd,
              serverName,
              initialized: false,
              acpChannelLive: false,
              resources: [],
              errors: [
                {
                  kind: 'mcp_resources' as const,
                  status: 'not_started' as const,
                  hint: 'ACP method not supported by this engine',
                },
              ],
            }),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/skills', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/skills';
    const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.workspaceService.getWorkspaceSkillsStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/tools', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/tools';
    try {
      res.status(200).json(
        await runInRuntimeGeneration(runtime, () =>
          fallbackOnAcpMethodNotFound(
            () => runtime.bridge.getWorkspaceToolsStatus(),
            () => ({
              v: STATUS_SCHEMA_VERSION,
              workspaceCwd: runtime.workspaceCwd,
              initialized: true as const,
              acpChannelLive: true,
              tools: [],
            }),
          ),
        ),
      );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });

  app.get('/workspaces/:workspace/providers', async (req, res) => {
    const runtime = resolveTrustedRuntime(workspaceRegistry, req, res);
    if (!runtime) return;
    const route = 'GET /workspaces/:workspace/providers';
    const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
    try {
      res
        .status(200)
        .json(
          await runInRuntimeGeneration(runtime, () =>
            runtime.workspaceService.getWorkspaceProvidersStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route });
    }
  });
}

export function registerWorkspaceDiagnosticStatusRoutes(
  app: Application,
  deps: RegisterWorkspaceStatusRoutesDeps & {
    workspaceRegistry: WorkspaceRegistry;
    hooksWriteAvailable?: boolean;
  },
): void {
  const { boundWorkspace, workspace, mutate, sendBridgeError } = deps;
  const buildWorkspaceCtx = createBuildWorkspaceCtx(boundWorkspace);
  // TODO(#4175 PR 24 — PermissionMediator audit log): emit an
  // `audit.diagnostic_read` event from these two routes so a security
  // operator can correlate "who read what when". Read-only diagnostic
  // surfaces are reconnaissance vectors (env: secret-var presence;
  // preflight: workspace path + CLI entry + Node version) and the absence
  // of audit emission here is a deliberate scope deferral, not an
  // oversight — the audit topic does not yet exist; PR 24 lands the
  // shared `bridge.emitAudit` infrastructure that this and PR 18's
  // `fs.access` events will both use.
  app.get('/workspace/env', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/env');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspaceEnvStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/env' });
    }
  });

  app.get('/workspace/preflight', async (_req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/preflight');
      res
        .status(200)
        .json(
          await runInCapturedGeneration(deps.captureGenerationAssertion, () =>
            workspace.getWorkspacePreflightStatus(ctx),
          ),
        );
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/preflight' });
    }
  });

  // GET /workspace/hooks — read-only hook configuration status.
  app.get('/workspace/hooks', async (req, res) => {
    try {
      const ctx = buildWorkspaceCtx('GET /workspace/hooks');
      const environment =
        deps.workspaceRegistry.primary.env.mode === 'runtime-overlay'
          ? (deps.workspaceRegistry.primary.env.effectiveEnv ?? {})
          : deps.workspaceRegistry.primary.env.effectiveEnv;
      const status = await runInCapturedGeneration(
        deps.captureGenerationAssertion,
        () =>
          workspace.getWorkspaceHooksStatus(ctx, {
            includeHealth: req.query['includeHealth'] === 'true',
            ...(environment !== undefined ? { environment } : {}),
          }),
      );
      res
        .status(200)
        .json({ ...status, writable: deps.hooksWriteAvailable !== false });
    } catch (err) {
      sendBridgeError(res, err, { route: 'GET /workspace/hooks' });
    }
  });

  // POST /workspace/hooks/approve — explicit user trust decision for the
  // workspace's pending project hooks. Deliberately not gated on workspace
  // trust: the untrusted state is exactly when this decision is needed.
  // Not session/request_permission: automation clients auto-answer those.
  app.post(
    '/workspace/hooks/approve',
    mutate({ strict: true }),
    async (req, res) => {
      const decision = (req.body as Record<string, unknown> | undefined)?.[
        'decision'
      ];
      if (decision !== 'approve' && decision !== 'reject') {
        res.status(400).json({
          error: '`decision` must be "approve" or "reject"',
          code: 'invalid_hooks_decision',
        });
        return;
      }
      const hash = (req.body as Record<string, unknown> | undefined)?.['hash'];
      if (hash !== undefined && typeof hash !== 'string') {
        res.status(400).json({
          error: '`hash` must be the hash string from the hooks status',
          code: 'invalid_hooks_hash',
        });
        return;
      }
      try {
        const ctx = buildWorkspaceCtx('POST /workspace/hooks/approve');
        const result = await runInCapturedGeneration(
          deps.captureGenerationAssertion,
          () => workspace.approveProjectHooks(ctx, decision, hash),
        );
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof WorkspaceProjectHooksNotPendingError) {
          res.status(400).json({
            error: err.message,
            code: 'project_hooks_not_pending',
          });
          return;
        }
        if (err instanceof WorkspaceProjectHooksChangedError) {
          res.status(409).json({
            error: err.message,
            code: 'project_hooks_changed',
          });
          return;
        }
        sendBridgeError(res, err, { route: 'POST /workspace/hooks/approve' });
      }
    },
  );
}

export function registerWorkspaceQualifiedDiagnosticStatusRoutes(
  app: Application,
  deps: Pick<RegisterWorkspaceStatusRoutesDeps, 'sendBridgeError'> & {
    workspaceRegistry: WorkspaceRegistry;
    hooksWriteAvailable?: boolean;
  },
): void {
  const { workspaceRegistry, sendBridgeError } = deps;
  for (const [pathSuffix, methodName] of [
    ['env', 'getWorkspaceEnvStatus'],
    ['preflight', 'getWorkspacePreflightStatus'],
    ['hooks', 'getWorkspaceHooksStatus'],
  ] as const) {
    app.get(`/workspaces/:workspace/${pathSuffix}`, async (req, res) => {
      // The hooks status reports the pending trust decision, so it must
      // stay readable exactly when the workspace is untrusted — same
      // posture as the qualified approve POST. Env/preflight keep the
      // trusted gate.
      const runtime =
        methodName === 'getWorkspaceHooksStatus'
          ? resolveWorkspaceRuntimeFromParam(workspaceRegistry, req, res)
          : resolveTrustedRuntime(workspaceRegistry, req, res);
      if (!runtime) return;
      const route = `GET /workspaces/:workspace/${pathSuffix}`;
      const ctx = createBuildWorkspaceCtx(runtime.workspaceCwd)(route);
      try {
        let result;
        switch (methodName) {
          case 'getWorkspaceEnvStatus':
            result = await runInRuntimeGeneration(runtime, () =>
              runtime.workspaceService.getWorkspaceEnvStatus(ctx),
            );
            break;
          case 'getWorkspacePreflightStatus':
            result = await runInRuntimeGeneration(runtime, () =>
              runtime.workspaceService.getWorkspacePreflightStatus(ctx),
            );
            break;
          case 'getWorkspaceHooksStatus': {
            const environment =
              runtime.env.mode === 'runtime-overlay'
                ? (runtime.env.effectiveEnv ?? {})
                : runtime.env.effectiveEnv;
            const hooksStatus = await runInRuntimeGeneration(runtime, () =>
              runtime.workspaceService.getWorkspaceHooksStatus(ctx, {
                includeHealth: req.query['includeHealth'] === 'true',
                ...(environment !== undefined ? { environment } : {}),
              }),
            );
            result = {
              ...hooksStatus,
              writable: deps.hooksWriteAvailable !== false,
            };
            break;
          }
          default:
            throw new Error(
              `Unsupported workspace status method: ${methodName}`,
            );
        }
        res.status(200).json(result);
      } catch (err) {
        sendBridgeError(res, err, { route });
      }
    });
  }
}
