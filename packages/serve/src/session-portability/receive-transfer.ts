/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Response } from 'express';
import { statSync } from 'node:fs';
import { mkdir, stat, statfs } from 'node:fs/promises';
import { z } from 'zod';
import type { DaemonLinkGrant } from '../daemon-link-grants.js';
import {
  daemonLinkAuth,
  type DaemonLinkRouteDeps,
} from '../routes/daemon-link.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  bundleLimits,
  directoryIdentity,
  check,
  sessionIdSchema,
  sha,
  type PortableContext,
} from './bundle.js';
import {
  assertDestinationReportStateAbsent,
  importSession,
  operationsDir,
  operationPath,
  readImport,
  verifyImport,
  type ImportRecord,
} from './import-session.js';
import {
  MOVE_VERIFICATION_VERSION,
  operationKey,
  receiveImport,
  withStaging,
} from './input.js';
import {
  portableContext,
  portableRoute,
  runImportOperation,
  supported,
  type PortabilityDeps,
} from './routes.js';

type ReceiverDeps = PortabilityDeps &
  Pick<
    DaemonLinkRouteDeps,
    'authenticator' | 'rateLimiter' | 'isDaemonDraining'
  >;

const transferOptions = z
  .object({
    protocolVersion: z.literal(1),
    receiverId: z.string().uuid(),
    workspaceGeneration: z.string().min(1),
    workspaceIdentity: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    sessionId: sessionIdSchema,
    includeArtifacts: z.boolean(),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(bundleLimits.maxSessionBundleBytes),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

function allowed(grant: DaemonLinkGrant, runtime: WorkspaceRuntime) {
  return grant.workspaces?.some(
    (id) => id === runtime.workspaceId || id === runtime.workspaceCwd,
  );
}

// Replacing a directory does not necessarily reload its registered runtime.
function transferGeneration(runtime: WorkspaceRuntime, directory: string) {
  return sha(JSON.stringify([runtime.generationGuard?.id, directory]));
}

function workspaceStorageIdentity(
  runtime: WorkspaceRuntime,
  directory: string,
) {
  try {
    const storage = statSync(operationsDir(runtime), { bigint: true });
    if (storage.isDirectory() && storage.ino && storage.birthtimeNs > 0n)
      return sha(
        [directory, storage.dev, storage.ino, storage.birthtimeNs].join(':'),
      );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return undefined;
}

function selection(
  ctx: PortableContext,
  grant: DaemonLinkGrant,
  directory: string,
  input: unknown,
) {
  const options = transferOptions.parse(input);
  check(
    options.receiverId === grant.id &&
      options.workspaceGeneration ===
        transferGeneration(ctx.runtime, directory),
    'workspace_changed',
    'Select the destination again.',
    409,
  );
  if (options.includeArtifacts)
    ctx.runtime.routeFileSystemFactory.assertCanWrite();
  return options;
}

function receipt(record: ImportRecord, verifyMove: boolean) {
  const { status, sessionId, operationId, workspaceId, artifacts, error } =
    record.state;
  return {
    protocolVersion: 1,
    ...record.transfer,
    operationId,
    workspaceId,
    sessionId,
    status,
    ...(verifyMove &&
      status === 'succeeded' && {
        moveVerificationVersion: MOVE_VERIFICATION_VERSION,
      }),
    artifacts: artifacts.map(({ artifactId, status }) => ({
      artifactId,
      status,
    })),
    ...(error && { code: error.code }),
  };
}

export function registerTransferReceiver(app: Application, deps: ReceiverDeps) {
  const base = '/daemon-link/session-transfers';
  const auth = daemonLinkAuth(deps, '16kb');
  const current = (res: Response) => {
    check(
      !deps.isDaemonDraining?.(),
      'draining',
      'This daemon is shutting down.',
      503,
    );
    const grant = deps.authenticator.currentGrant(
      res.locals['daemonLinkGrant'] as DaemonLinkGrant,
    );
    check(
      grant?.workspaces?.length,
      'workspace_not_allowed',
      'Transfer access required.',
      403,
    );
    return grant;
  };
  const context = (res: Response, id: string) => {
    const ctx = portableContext(deps, id);
    const grant = current(res);
    check(
      allowed(grant, ctx.runtime),
      'workspace_not_allowed',
      'Transfer access required.',
      403,
    );
    const directory = directoryIdentity(ctx.runtime);
    check(directory, 'target_changed', 'Destination directory changed.', 409);
    const assertGranted = () => {
      check(
        allowed(current(res), ctx.runtime),
        'workspace_not_allowed',
        'Transfer access required.',
        403,
      );
      check(
        directoryIdentity(ctx.runtime) === directory,
        'target_changed',
        'Destination directory changed.',
        409,
      );
    };
    const sendReceipt = async (record: ImportRecord, verifyMove = false) => {
      const send = () => {
        ctx.assertCurrent();
        assertGranted();
        res.json(receipt(record, verifyMove));
      };
      const { status, sessionId } = record.state;
      if (status !== 'succeeded') return send();
      check(sessionId);
      // Keep the session active while checking the files and sending confirmation.
      await deps.archiveCoordinator.runSharedMany([sessionId], async () => {
        await verifyImport(ctx, record, verifyMove);
        send();
      });
    };
    return { ctx, assertGranted, directory, sendReceipt };
  };

  app.get(
    base,
    auth,
    portableRoute(async (_req, res) => {
      const grant = current(res);
      res.json({
        protocolVersion: 1,
        receiverId: grant.id,
        workspaces: deps.workspaceRegistry.list().flatMap((runtime) => {
          if (!supported(runtime) || !allowed(grant, runtime)) return [];
          const directory = directoryIdentity(runtime);
          if (!directory) return [];
          return [
            {
              workspaceId: runtime.workspaceId,
              workspaceCwd: runtime.workspaceCwd,
              workspaceGeneration: transferGeneration(runtime, directory),
            },
          ];
        }),
      });
    }),
  );

  app.post(
    base + '/:workspace/check',
    auth,
    portableRoute(async (req, res) => {
      const { ctx, assertGranted, directory } = context(
        res,
        req.params['workspace']!,
      );
      const { runtime } = ctx;
      const { sessionId, sizeBytes } = selection(
        ctx,
        current(res),
        directory,
        req.body,
      );
      assertDestinationReportStateAbsent(
        createWorkspaceRuntimeSessionService(runtime),
        sessionId,
      );
      const staging = operationsDir(runtime);
      await mkdir(staging, { recursive: true, mode: 0o700 });
      const { bavail, bsize } = await statfs(staging);
      check(
        bavail * bsize >= sizeBytes,
        'insufficient_space',
        'Not enough free space.',
        507,
      );
      // Only the actual import holds a reservation through publication.
      const reservation = await deps.requestedSessionIdAdmission.reserveCreate(
        sessionId,
        runtime,
      );
      reservation.release();
      ctx.assertCurrent();
      assertGranted();
      res.json({
        protocolVersion: 1,
        receiverId: current(res).id,
        workspaceId: runtime.workspaceId,
        sessionId,
        workspaceIdentity: workspaceStorageIdentity(runtime, directory),
        moveVerificationVersion: MOVE_VERIFICATION_VERSION,
      });
    }),
  );

  app.post(
    base + '/:workspace',
    auth,
    portableRoute(async (req, res) => {
      const { ctx, assertGranted, directory, sendReceipt } = context(
        res,
        req.params['workspace']!,
      );
      const operationId = operationKey.parse(req.get('Idempotency-Key'));
      await withStaging(operationsDir(ctx.runtime), async (stage) => {
        const upload = await receiveImport(req, stage);
        const options = selection(ctx, current(res), directory, upload.options);
        check(
          upload.digest === options.digest &&
            (await stat(upload.file)).size === options.sizeBytes,
        );
        const assertTransferAccess = () => {
          assertGranted();
          check(
            !options.workspaceIdentity ||
              options.workspaceIdentity ===
                workspaceStorageIdentity(ctx.runtime, directory),
            'target_changed',
            'Destination session storage changed.',
            409,
          );
        };
        assertTransferAccess();
        await runImportOperation(ctx.runtime, async () => {
          const record = await importSession(deps, ctx, {
            file: upload.file,
            digest: upload.digest,
            filename: options.sessionId + '.zip',
            stage,
            operationId,
            transfer: {
              directory,
              assertGranted: assertTransferAccess,
              sessionId: options.sessionId,
              receiverId: options.receiverId,
            },
            options: {
              workspaceGeneration: options.workspaceGeneration,
              idPolicy: 'preserve',
              includeArtifacts: options.includeArtifacts,
            },
          });
          await sendReceipt(record);
        });
      });
    }),
  );

  app.get(
    base + '/:workspace/:operationId',
    auth,
    portableRoute(async (req, res) => {
      const { ctx, directory, sendReceipt } = context(
        res,
        req.params['workspace']!,
      );
      const journal = operationPath(
        ctx.runtime,
        req.params['operationId']!,
        current(res).id,
      );
      await runImportOperation(ctx.runtime, async () => {
        const record = await readImport(ctx, journal, directory);
        check(
          record?.transfer,
          'operation_not_found',
          'Unknown transfer.',
          404,
        );
        await sendReceipt(record, req.query['verifyMove'] === '1');
      });
    }),
  );
}
