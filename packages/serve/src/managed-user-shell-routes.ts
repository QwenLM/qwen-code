/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  type ManagedRuntimeTerminals,
  type UserShellEnvironmentFactory,
  UserShellNotStartedError,
} from './managed-runtime-terminal.js';
import { MANAGED_USER_SHELL_WORKER_ROUTE } from './managed-runtime-route-definitions.js';
export { MANAGED_USER_SHELL_WORKER_ROUTE };

export function registerManagedUserShellRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  terminals: ManagedRuntimeTerminals,
  createEnvironment?: UserShellEnvironmentFactory,
): () => Promise<void> {
  const pending = createEnvironment ? new Set<Promise<unknown>>() : undefined;
  app.post(
    MANAGED_USER_SHELL_WORKER_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(
      MANAGED_USER_SHELL_WORKER_ROUTE.requestBodyLimitBytes,
    ),
    async (req: Request, res: Response) => {
      const input: unknown = req.body;
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        res.status(400).json({ code: 'managed_user_shell_invalid' });
        return;
      }
      const { protocolVersion, sessionId, executionId, cwdRelative, command } =
        input as Record<string, unknown>;
      if (
        Object.keys(input).sort().join(',') !==
          'command,cwdRelative,executionId,protocolVersion,sessionId' ||
        protocolVersion !== 1 ||
        typeof sessionId !== 'string' ||
        !/^[A-Za-z0-9._-]{1,64}$/.test(sessionId) ||
        typeof executionId !== 'string' ||
        typeof cwdRelative !== 'string' ||
        cwdRelative.length > 512 ||
        typeof command !== 'string' ||
        !command.trim() ||
        command.includes('\0') ||
        command.length > 8192
      ) {
        res.status(400).json({ code: 'managed_user_shell_invalid' });
        return;
      }
      const cancellation = new AbortController();
      const onClose = () => cancellation.abort();
      res.once('close', onClose);
      const running = terminals.runCommand(
        sessionId,
        executionId,
        cwdRelative,
        command,
        cancellation.signal,
        createEnvironment,
      );
      pending?.add(running);
      try {
        const outcome = await running;
        if (!res.destroyed) {
          res.json({ protocolVersion, executionId, ...outcome });
        }
      } catch (error) {
        if (!res.destroyed) {
          const code =
            error instanceof UserShellNotStartedError
              ? 'managed_user_shell_not_started'
              : 'managed_user_shell_unavailable';
          res.status(409).json({ code });
        }
      } finally {
        pending?.delete(running);
        res.off('close', onClose);
      }
    },
    handleManagedRuntimeJsonError,
  );
  // Closing the HTTP connections doesn't wait for asynchronous HOME cleanup.
  return async () => {
    if (pending) await Promise.allSettled(pending);
  };
}
