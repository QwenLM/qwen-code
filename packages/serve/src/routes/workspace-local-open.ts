/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  isLocalMediaOrDocument,
  LocalPathOpenUnavailableError,
  openPathLocally,
  openTerminalLocally,
} from '../local-path-open.js';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { requestHasOperatorAuthority } from '../auth.js';
import { isLoopbackAddress, isLoopbackBind } from '../loopback-binds.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import {
  localFileApplications,
  openWithApplication,
  revealLocalFile,
} from '../local-file-applications.js';
import { parseClientIdHeader, safeBody } from '../server/request-helpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';

type LocalOpenTarget = 'folder' | 'terminal';

export function registerWorkspaceLocalOpenRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    localFileOpenAvailable?: boolean;
    trustedLoopbackMode?: boolean;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    /** Test/embed override for the OS handoff; production uses the util. */
    openPathLocally?: (path: string) => Promise<void>;
    /** Test/embed override for the OS handoff; production uses the util. */
    openTerminalLocally?: (path: string) => Promise<void>;
  },
): void {
  const openLocally = deps.openPathLocally ?? openPathLocally;
  const openTerminal = deps.openTerminalLocally ?? openTerminalLocally;

  app.post(
    '/workspaces/:workspace/open',
    deps.mutate(),
    async (req: Request, res: Response) => {
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      const target: LocalOpenTarget =
        safeBody(req)['target'] === 'terminal' ? 'terminal' : 'folder';
      try {
        // The opened path is always the resolved registered workspace cwd —
        // never client-supplied beyond the route param.
        if (target === 'terminal') {
          await openTerminal(runtime.workspaceCwd);
        } else {
          await openLocally(runtime.workspaceCwd);
        }
        res
          .status(200)
          .json({ kind: 'workspace-local-open', opened: true, target });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof LocalPathOpenUnavailableError) {
          writeStderrLine(`qwen serve: local path open unavailable: ${detail}`);
          res.status(501).json({
            error: 'Local path open is unavailable',
            code: 'local_path_open_unavailable',
          });
          return;
        }
        writeStderrLine(`qwen serve: local path open failed: ${detail}`);
        res.status(500).json({
          error: 'Failed to open workspace locally',
          code: 'local_path_open_failed',
        });
      }
    },
  );

  app.post(
    '/workspaces/:workspace/open-file',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const peer = req.socket.remoteAddress?.replace(/^::ffff:/i, '');
      const origin = req.get('Origin');
      if (
        !deps.localFileOpenAvailable ||
        listenerIdentityOf(req).kind !== 'primary' ||
        !peer ||
        !isLoopbackAddress(peer) ||
        !req.hostname ||
        !isLoopbackBind(req.hostname) ||
        (origin && origin !== `${req.protocol}://${req.get('Host')}`) ||
        !requestHasOperatorAuthority(req, deps.trustedLoopbackMode === true)
      ) {
        res.status(403).json({ error: 'Local file actions are unavailable' });
        return;
      }
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      const clientId = parseClientIdHeader(req, res);
      if (clientId === null) return;
      const { path: relative, action, applicationId } = safeBody(req);
      if (
        runtime.routeFileSystemFactory.sshWorkspace ||
        typeof relative !== 'string' ||
        path.isAbsolute(relative) ||
        relative.split(/[\\/]/).includes('..') ||
        !isLocalMediaOrDocument(relative) ||
        (action !== 'open' &&
          action !== 'reveal' &&
          action !== 'applications') ||
        (applicationId !== undefined &&
          (action !== 'open' ||
            typeof applicationId !== 'string' ||
            !applicationId))
      ) {
        res.status(400).json({ error: 'Invalid local file action' });
        return;
      }
      const fs = runtime.routeFileSystemFactory.forRequest({
        originatorClientId: clientId,
        route: 'POST /workspaces/:workspace/open-file',
      });
      try {
        const root = await realpath(runtime.workspaceCwd);
        const file = await fs.resolve(relative, 'read');
        if (
          file !== path.resolve(root, relative) ||
          (await fs.stat(file)).kind !== 'file'
        ) {
          res.status(403).json({ error: 'Expected a regular workspace file' });
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (action === 'applications') {
          const apps = await localFileApplications(file, true);
          runtime.generationGuard?.assertOpen();
          res.json({
            applications: apps.map(({ id, name, icon, isDefault }) => ({
              id,
              name,
              icon,
              isDefault,
            })),
          });
          return;
        }
        const application =
          applicationId === undefined
            ? undefined
            : (await localFileApplications(file, false)).find(
                (candidate) => candidate.id === applicationId,
              );
        if (applicationId !== undefined && !application) {
          res
            .status(400)
            .json({ error: 'Application is unavailable for this file' });
          return;
        }
        if ((await realpath(file)) !== file) {
          res.status(403).json({ error: 'Workspace file changed' });
          return;
        }
        runtime.generationGuard?.assertOpen();
        if (application) {
          await openWithApplication(file, application);
        } else if (action === 'reveal') {
          await revealLocalFile(file);
        } else {
          await openLocally(file);
        }
        res.json({ opened: true });
      } catch (error) {
        // execFile messages can include the full command and local paths.
        const detail =
          error instanceof Error && 'code' in error
            ? `${error.name} (${error.code})`
            : error instanceof Error
              ? error.message
              : String(error);
        writeStderrLine(`qwen serve: local file ${action} failed: ${detail}`);
        if (sendGenerationClosedError(res, error)) return;
        if (error instanceof LocalPathOpenUnavailableError) {
          res.status(501).json({
            error: 'Local path open is unavailable',
            code: 'local_path_open_unavailable',
          });
          return;
        }
        res.status(500).json({
          code: 'local_path_open_failed',
          error: 'Could not access the workspace file or its local application',
        });
      }
    },
  );
}
