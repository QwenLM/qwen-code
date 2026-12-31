/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedAgentProvider } from '../managed-agent-provider';
import type { ComputeNodesMessages } from './compute-nodes-messages';
import type { WorkerGatewayClient } from './worker-gateway-client';

export async function withWorkerTimeout<T>(
  parent: AbortSignal | undefined,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  parent?.throwIfAborted();
  parent?.addEventListener('abort', abort, { once: true });
  const timeout = globalThis.setTimeout(() => {
    controller.abort(
      new DOMException('Worker request timed out', 'TimeoutError'),
    );
  }, 30_000);
  const { signal } = controller;
  try {
    // Custom transports may ignore abort, so also stop waiting locally.
    return await Promise.race([
      new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
      request(signal),
    ]);
  } finally {
    globalThis.clearTimeout(timeout);
    parent?.removeEventListener('abort', abort);
  }
}

type WorkspaceBinding = NonNullable<ManagedAgentProvider['workspaceBinding']>;

export function createPersonalWorkerBinding(
  gateway: WorkerGatewayClient,
): NonNullable<WorkspaceBinding['personalWorker']> {
  return {
    listNodes: (request) =>
      withWorkerTimeout(request?.signal, (signal) =>
        gateway.listNodes({ signal }),
      ),
    listDirectory: (nodeId, path, request) =>
      withWorkerTimeout(request?.signal, (signal) =>
        gateway.listDirectory(nodeId, path, signal),
      ),
    probeDirectory: (nodeId, path, request) =>
      withWorkerTimeout(request?.signal, (signal) =>
        gateway.probeDirectory(nodeId, path, signal),
      ),
    createWorkspace: (request, command) =>
      withWorkerTimeout(command.signal, (signal) =>
        gateway.createWorkspace(
          { ...request, idempotencyKey: command.idempotencyKey },
          signal,
        ),
      ),
  };
}

export async function readPersonalWorkspace(
  binding: WorkspaceBinding,
  workspaceId: string,
  clientId: string,
  signal: AbortSignal,
  copy: ComputeNodesMessages,
) {
  const created = await withWorkerTimeout(signal, (requestSignal) =>
    binding.get(workspaceId, { clientId, signal: requestSignal }),
  );
  if (
    created.workspaceId !== workspaceId ||
    created.state !== 'active' ||
    !created.canCreateSession
  ) {
    throw new Error(copy.remoteDirectoryWorkspaceUnavailable);
  }
  return created;
}
