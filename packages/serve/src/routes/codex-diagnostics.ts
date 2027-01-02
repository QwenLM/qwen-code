/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler } from 'express';
import { requestHasOperatorAuthority } from '../auth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { isLoopbackBind } from '../loopback-binds.js';
import { getRequestOAuthSession } from '../remote-oauth/csrf.js';
import { detectFromLoopback } from '../server/request-helpers.js';
import { diagnoseCodex } from '../session-agents/codex-diagnostics.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { resolveTrustedRuntime } from '../workspace-route-runtime.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';

export function canDiagnoseCodex(
  req: Request,
  runtime: WorkspaceRuntime,
  trustedLoopbackMode: boolean,
) {
  const origin = req.get('Origin');
  return (
    runtime.trusted &&
    !runtime.generationGuard?.closed &&
    !isInternalWorkspaceRuntime(runtime) &&
    !runtime.routeFileSystemFactory.sshWorkspace &&
    runtime.bridge.permissionPolicy === 'first-responder' &&
    listenerIdentityOf(req).kind === 'primary' &&
    detectFromLoopback(req) &&
    !!req.hostname &&
    isLoopbackBind(req.hostname) &&
    (!origin || origin === `${req.protocol}://${req.get('Host')}`) &&
    !getRequestOAuthSession(req) &&
    requestHasOperatorAuthority(req, trustedLoopbackMode)
  );
}

export function registerCodexDiagnostics(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    mutate: (opts: { strict: boolean }) => RequestHandler;
    allowed: (req: Request, runtime: WorkspaceRuntime) => boolean;
    daemonEnv: NodeJS.ProcessEnv;
  },
) {
  app.post(
    '/workspaces/:workspace/codex/diagnostics',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      const active = () =>
        deps.workspaceRegistry.getByWorkspaceId(runtime.workspaceId) ===
          runtime && deps.allowed(req, runtime);
      if (!active()) {
        res.status(403).json({ error: 'codex_diagnostics_unavailable' });
        return;
      }
      const env =
        runtime.env.effectiveEnv ??
        (runtime.env.mode === 'parent-process' ? deps.daemonEnv : {});
      const result = await diagnoseCodex(
        runtime.workspaceCwd,
        env,
        active,
      ).catch(() => ({ status: 'failed' }));
      if (!active()) {
        res.status(409).json({ error: 'workspace_changed' });
        return;
      }
      res.json(result);
    },
  );
}
