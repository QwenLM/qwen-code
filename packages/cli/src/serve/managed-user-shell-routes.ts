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
import type { ManagedRuntimeTerminals } from './managed-runtime-terminal.js';

export const MANAGED_USER_SHELL_WORKER_ROUTE = Object.freeze({
  key: 'user-shell',
  method: 'POST',
  path: '/internal/managed-runtime/v3/user-shell',
  protocolVersion: 1,
  requestBodyLimitBytes: 64 * 1024,
  responseBodyLimitBytes: 128 * 1024,
  cacheControl: 'no-store',
} as const);

export function registerManagedUserShellRoutes(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  terminals: ManagedRuntimeTerminals,
): void {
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
      try {
        const outcome = await terminals.runCommand(
          sessionId,
          executionId,
          cwdRelative,
          command,
          cancellation.signal,
        );
        if (!res.destroyed) {
          res.json({ protocolVersion, executionId, ...outcome });
        }
      } catch {
        if (!res.destroyed) {
          res.status(409).json({ code: 'managed_user_shell_unavailable' });
        }
      } finally {
        res.off('close', onClose);
      }
    },
    handleManagedRuntimeJsonError,
  );
}
