/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, RequestHandler } from 'express';
import { z } from 'zod';
import { DAEMON_LINK_LABEL } from '../daemon-link-grants.js';
import { readDaemonLinks, sessionTransferLinksPath } from '../daemon-links.js';
import { check, sessionIdSchema } from './bundle.js';
import { operationKey } from './input.js';
import {
  portableContext,
  portableRoute,
  type PortabilityDeps,
} from './routes.js';
import {
  getTransferStatus,
  sendTransfer,
  type TransferRecord,
} from './send-transfer.js';
import { discoverTransferTarget } from './transfer-client.js';

const link = z.string().regex(DAEMON_LINK_LABEL);
const selection = z
  .object({
    sessionId: sessionIdSchema,
    workspaceGeneration: z.string().min(1),
    linkName: link,
    receiverId: z.string().uuid(),
    targetWorkspaceId: z.string().regex(/^[a-f0-9]{16}$/),
    targetWorkspaceGeneration: z.string().min(1),
    includeArtifacts: z.boolean(),
  })
  .strict();

function result({ item, move, status }: TransferRecord) {
  check(move, 'operation_not_found', 'Unknown move operation.', 404);
  const {
    operationId,
    sessionId,
    sourceWorkspaceId,
    workspaceId,
    receiverId,
    linkName,
    includeArtifacts,
  } = item;
  const files = new Map(move.files.map((f) => [f.artifactId, f]));
  return {
    operationId,
    sessionId,
    sourceWorkspaceId,
    workspaceId,
    receiverId,
    linkName,
    includeArtifacts,
    status: status === 'confirmed' ? 'cleanup_pending' : status,
    artifacts: item.artifacts.map((artifact) => {
      const file = files.get(artifact.artifactId);
      // Before confirmation the journal only describes the expected files.
      let outcome = artifact.status;
      if (outcome === 'restored' && file?.source !== 'released') {
        if (status === 'failed') outcome = 'failed';
        if (status === 'awaiting_confirmation') outcome = 'pending';
        if (status === 'target_changed') outcome = 'unverified';
      }
      return {
        artifactId: artifact.artifactId,
        status: outcome,
        source:
          file?.source === 'pending' && status !== 'confirmed'
            ? 'retained'
            : (file?.source ?? 'retained'),
        reason: file?.reason,
      };
    }),
  };
}

export function registerTransferRoutes(
  app: Application,
  deps: PortabilityDeps,
  strict: RequestHandler,
) {
  const targets = '/workspaces/:workspace/session-transfer-targets';
  const moves = '/workspaces/:workspace/session-transfers';
  app.get(
    targets,
    strict,
    portableRoute(async (req, res) => {
      portableContext(deps, req.params['workspace']!);
      res.json({
        links: readDaemonLinks(sessionTransferLinksPath()).map((l) => l.name),
      });
    }),
  );
  app.get(
    targets + '/:link',
    strict,
    portableRoute(async (req, res) => {
      const ctx = portableContext(deps, req.params['workspace']!);
      const target = await discoverTransferTarget(
        link.parse(req.params['link']),
      );
      ctx.assertCurrent();
      res.json(target);
    }),
  );
  app.post(
    moves,
    strict,
    portableRoute(async (req, res) => {
      const {
        workspaceGeneration,
        targetWorkspaceId,
        targetWorkspaceGeneration,
        ...input
      } = selection.parse(req.body);
      const record = await sendTransfer(
        deps,
        {
          ...input,
          operationId: operationKey.parse(req.get('Idempotency-Key')),
          sourceWorkspaceId: req.params['workspace']!,
          sourceGeneration: workspaceGeneration,
          workspaceId: targetWorkspaceId,
          workspaceGeneration: targetWorkspaceGeneration,
        },
        'move',
      );
      res.json(result(record));
    }),
  );
  app.get(
    moves + '/:operationId',
    strict,
    portableRoute(async (req, res) => {
      res.json(
        result(
          await getTransferStatus(
            deps,
            req.params['workspace']!,
            req.params['operationId']!,
            'move',
          ),
        ),
      );
    }),
  );
}
