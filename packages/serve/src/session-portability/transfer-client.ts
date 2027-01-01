/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { openAsBlob } from 'node:fs';
import { z } from 'zod';
import { fetchDaemonLink, readCapped } from '../daemon-link-client.js';
import {
  daemonLinkUrl,
  type DaemonLink,
  readDaemonLinks,
  sessionTransferLinksPath,
} from '../daemon-links.js';
import { check, PortabilityError, sessionIdSchema } from './bundle.js';
import { MOVE_VERIFICATION_VERSION, operationKey } from './input.js';

const workspaceId = z.string().regex(/^[a-f0-9]{16}$/);
const receiver = z.object({
  protocolVersion: z.literal(1),
  receiverId: z.string().uuid(),
});
const targets = receiver.extend({
  workspaces: z.array(
    z.object({
      workspaceId,
      workspaceGeneration: z.string().min(1),
      workspaceCwd: z.string().min(1),
    }),
  ),
});
const destination = receiver.extend({
  workspaceId,
  sessionId: sessionIdSchema,
  moveVerificationVersion: z.number().optional(),
});
const preflightResult = destination.extend({
  workspaceIdentity: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
const receipt = destination.extend({
  digest: z.string(),
  includeArtifacts: z.boolean(),
  operationId: operationKey,
  status: z.enum(['succeeded', 'pending', 'failed']),
  code: z.string().optional(),
  artifacts: z.array(z.object({ artifactId: z.string(), status: z.string() })),
});

export type TransferPurpose = 'copy' | 'move';

export type TransferInput = {
  sourceWorkspaceId: string;
  sourceGeneration: string;
  sessionId: string;
  operationId: string;
  linkName: string;
  receiverId: string;
  workspaceId: string;
  workspaceGeneration: string;
  includeArtifacts: boolean;
};

export type TransferSnapshot = TransferInput & {
  digest: string;
  sizeBytes: number;
  exportedAt: string;
  sourceVersion: string;
  targetIdentity?: string;
  artifacts: Array<{ artifactId: string; status: string }>;
};

export function configuredLink(name: string) {
  const link = readDaemonLinks(sessionTransferLinksPath()).find(
    (entry) => entry.name === name,
  );
  check(
    link,
    'unknown_target',
    'Select a configured transfer destination.',
    404,
  );
  return link;
}

export function destinationReportStateConflict() {
  return new PortabilityError(
    409,
    'session_artifact_snapshot',
    'The destination has saved report state for this session ID. Choose another destination or have its operator inspect the report state.',
  );
}

async function request(
  link: DaemonLink,
  route = '',
  {
    body,
    key,
    verifyMove,
  }: {
    body?: FormData | string;
    key?: string;
    verifyMove?: boolean;
  } = {},
) {
  const url = daemonLinkUrl({ url: link.url });
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  url.pathname += 'daemon-link/session-transfers' + route;
  if (verifyMove) url.searchParams.set('verifyMove', '1');
  let response: Response;
  let data: unknown;
  try {
    response = await fetchDaemonLink(url, {
      redirect: 'error',
      method: body ? 'POST' : 'GET',
      body,
      headers: {
        Authorization: 'Bearer ' + link.secret,
        ...(key && { 'Idempotency-Key': key }),
        ...(typeof body === 'string' && { 'Content-Type': 'application/json' }),
      },
      signal: AbortSignal.timeout(key ? 300_000 : 30_000),
    });
    data = JSON.parse(await readCapped(response, 1024 * 1024));
  } catch {
    throw new PortabilityError(
      502,
      'target_unavailable',
      'Could not read a response from the transfer destination.',
    );
  }
  if (!response.ok) {
    const error = z.object({ code: z.string() }).safeParse(data);
    if (response.status === 404 && error.data?.code === 'operation_not_found')
      return undefined;
    if (
      response.status === 409 &&
      error.data?.code === 'session_artifact_snapshot'
    )
      throw destinationReportStateConflict();
    if (response.status === 409 && error.data?.code === 'target_changed')
      throw new PortabilityError(
        409,
        'target_changed',
        'The received session changed.',
      );
    throw new PortabilityError(
      response.status,
      'transfer_rejected',
      'Transfer rejected by destination.',
    );
  }
  return data;
}

export async function discoverTransferTarget(name: string) {
  const result = targets.safeParse(await request(configuredLink(name)));
  check(
    result.success,
    'target_unavailable',
    'Invalid transfer destination response.',
    502,
  );
  return result.data;
}

function options(item: TransferSnapshot) {
  const {
    receiverId,
    workspaceGeneration,
    targetIdentity,
    sessionId,
    includeArtifacts,
    digest,
    sizeBytes,
  } = item;
  return {
    protocolVersion: 1,
    receiverId,
    workspaceGeneration,
    ...(targetIdentity && { workspaceIdentity: targetIdentity }),
    sessionId,
    includeArtifacts,
    digest,
    sizeBytes,
  };
}

function matches(target: z.infer<typeof destination>, item: TransferSnapshot) {
  return (
    target.receiverId === item.receiverId &&
    target.workspaceId === item.workspaceId &&
    target.sessionId === item.sessionId
  );
}

export async function preflight(
  item: TransferSnapshot,
  purpose: TransferPurpose,
) {
  const link = configuredLink(item.linkName);
  const reply = await request(
    link,
    '/' + workspaceId.parse(item.workspaceId) + '/check',
    { body: JSON.stringify(options(item)) },
  );
  const target = preflightResult.safeParse(reply);
  check(
    target.success && matches(target.data, item),
    'target_changed',
    'The destination changed.',
    409,
  );
  check(
    purpose !== 'move' ||
      target.data.moveVerificationVersion === MOVE_VERIFICATION_VERSION,
    'target_move_unsupported',
    'Upgrade the destination daemon to move sessions.',
    409,
  );
  return { link, targetIdentity: target.data.workspaceIdentity };
}

export async function upload(
  item: TransferSnapshot,
  file: string,
  checked: DaemonLink,
) {
  const form = new FormData();
  form.set('options', JSON.stringify(options(item)));
  form.set(
    'file',
    await openAsBlob(file, { type: 'application/zip' }),
    item.sessionId + '.zip',
  );
  const current = configuredLink(item.linkName);
  check(
    current.url === checked.url && current.secret === checked.secret,
    'target_changed',
    'The transfer link changed after preflight.',
    409,
  );
  await request(checked, '/' + item.workspaceId, {
    body: form,
    key: item.operationId,
  });
}

export async function confirm(
  item: TransferSnapshot,
  purpose: TransferPurpose,
) {
  const reply = await request(
    configuredLink(item.linkName),
    '/' +
      workspaceId.parse(item.workspaceId) +
      '/' +
      operationKey.parse(item.operationId),
    { verifyMove: purpose === 'move' },
  );
  if (reply === undefined) return 'missing';
  const saved = receipt.parse(reply);
  if (
    !matches(saved, item) ||
    saved.operationId !== item.operationId ||
    saved.digest !== item.digest ||
    saved.includeArtifacts !== item.includeArtifacts
  )
    return 'target_changed';
  if (saved.status === 'failed' && saved.code === 'session_artifact_snapshot')
    return 'report_state_conflict';
  if (saved.status === 'failed')
    return saved.code === 'target_changed' ? 'target_changed' : 'failed';
  if (
    saved.status === 'pending' ||
    (purpose === 'move' &&
      saved.moveVerificationVersion !== MOVE_VERIFICATION_VERSION)
  )
    return 'awaiting_confirmation';
  if (
    saved.artifacts.length !== item.artifacts.length ||
    !saved.artifacts.every(({ artifactId, status }, index) => {
      const expected = item.artifacts[index]!;
      return expected.artifactId === artifactId && expected.status === status;
    })
  )
    return 'target_changed';
  return 'confirmed';
}
