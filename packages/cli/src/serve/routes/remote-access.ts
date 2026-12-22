/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler } from 'express';
import { writeStderrLineSafe } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import {
  requestHasOperatorAuthority,
  requestWasAuthenticated,
} from '../auth.js';
import { isLoopbackAddress, isLoopbackBind } from '../loopback-binds.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import {
  RemoteAccessError,
  type PrimaryOriginApprovalManager,
} from '../primary-origin-approval.js';
import type { RemoteAccessService } from '../remote-access.js';

export function registerRemoteAccessRoutes(
  app: Application,
  deps: {
    service: RemoteAccessService;
    primaryOrigins?: PrimaryOriginApprovalManager;
    primaryHostname: string;
    trustedLoopbackMode: boolean;
    mutate: (options?: { strict?: boolean }) => RequestHandler;
    isDraining?: () => boolean;
  },
) {
  const externallyConfigured = !isLoopbackBind(deps.primaryHostname);
  const canManage = (req: Request) =>
    !externallyConfigured &&
    listenerIdentityOf(req).kind === 'primary' &&
    Boolean(
      req.socket.remoteAddress && isLoopbackAddress(req.socket.remoteAddress),
    ) &&
    requestHasOperatorAuthority(req, deps.trustedLoopbackMode);
  const canManageExternalOrigins = (req: Request) =>
    externallyConfigured &&
    deps.primaryOrigins !== undefined &&
    listenerIdentityOf(req).kind === 'primary' &&
    requestWasAuthenticated(req);

  const externalOriginResponse = () => ({
    active: false,
    canManage: false,
    canManageOrigins: true,
    externallyConfigured: true,
    ...deps.primaryOrigins!.status(),
  });

  // This is process-global administration, never selected-workspace state.
  app.get('/remote-access', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (canManage(req)) {
      res.json({
        ...deps.service.status(),
        canManage: true,
        externallyConfigured,
      });
      return;
    }
    if (canManageExternalOrigins(req)) {
      res.json(externalOriginResponse());
      return;
    }
    res.json({
      active: deps.service.status().active,
      canManage: false,
      externallyConfigured,
    });
  });

  for (const action of [
    'enable',
    'disable',
    'reveal',
    'reset-token',
    'origins',
    'dismiss-rejected-origin',
  ] as const) {
    app.post(
      `/remote-access/${action}`,
      deps.mutate({ strict: true }),
      async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const originAction =
          action === 'origins' || action === 'dismiss-rejected-origin';
        const manageLocal = canManage(req);
        const manageExternal = originAction && canManageExternalOrigins(req);
        if (!manageLocal && !manageExternal) {
          res.status(403).json({
            code: 'local_operator_required',
            error:
              'Manage remote access from this daemon’s authorized local settings.',
          });
          return;
        }
        if (deps.isDraining?.()) {
          res.status(503).json({
            code: 'daemon_draining',
            error: 'The daemon is shutting down.',
          });
          return;
        }
        const body: unknown = req.body;
        const input =
          typeof body === 'object' && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : {};
        try {
          if (
            (input['address'] !== undefined &&
              typeof input['address'] !== 'string') ||
            (input['port'] !== undefined &&
              typeof input['port'] !== 'number') ||
            ((action === 'origins' || input['origins'] !== undefined) &&
              (!Array.isArray(input['origins']) ||
                !input['origins'].every(
                  (entry: unknown) => typeof entry === 'string',
                ))) ||
            (action === 'dismiss-rejected-origin' &&
              (typeof input['origin'] !== 'string' ||
                input['origin'].trim().length === 0))
          ) {
            throw new RemoteAccessError(
              'invalid_options',
              'Invalid remote access options.',
            );
          }
          const options = input as {
            address?: string;
            port?: number;
            origins?: string[];
            origin?: string;
          };
          if (manageExternal) {
            const status =
              action === 'origins'
                ? await deps.primaryOrigins!.updateOrigins(
                    options.origins ?? [],
                  )
                : await deps.primaryOrigins!.dismissRejectedOrigin(
                    options.origin!,
                  );
            res.json({
              active: false,
              canManage: false,
              canManageOrigins: true,
              externallyConfigured: true,
              ...status,
            });
            return;
          }
          const status =
            action === 'enable'
              ? await deps.service.enable(options)
              : action === 'disable'
                ? await deps.service.disable()
                : action === 'reset-token'
                  ? await deps.service.resetToken()
                  : action === 'origins'
                    ? await deps.service.updateOrigins(options.origins ?? [])
                    : action === 'dismiss-rejected-origin'
                      ? await deps.service.dismissRejectedOrigin(
                          options.origin!,
                        )
                      : deps.service.reveal();
          res.json({ ...status, canManage: true, externallyConfigured });
        } catch (error) {
          if (error instanceof RemoteAccessError) {
            res.status(409).json({ code: error.code, error: error.message });
            return;
          }
          // An unexpected failure (e.g. a cert file removed after boot) can
          // carry internal detail such as an absolute server path. Log it for
          // the operator and answer the client with a generic message instead
          // of echoing the raw error (R1-6).
          writeStderrLineSafe(
            `qwen serve: remote access operation failed: ${
              error instanceof Error
                ? (error.stack ?? error.message)
                : String(error)
            }`,
          );
          res.status(500).json({
            code: 'remote_access_failed',
            error: 'Remote access operation failed.',
          });
        }
      },
    );
  }
}
