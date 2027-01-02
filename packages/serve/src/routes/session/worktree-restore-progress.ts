/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request } from 'express';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../../workspace-registry.js';

export interface RestoreProgress {
  stage:
    | 'preparing'
    | 'checkout'
    | 'scanning'
    | 'extracting'
    | 'links'
    | 'verifying'
    | 'loading';
  percent?: number;
}

function operationKey(req: Request, cwd: unknown, operationId: unknown) {
  if (
    typeof cwd !== 'string' ||
    !cwd ||
    typeof operationId !== 'string' ||
    !/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(
      operationId,
    )
  )
    return undefined;
  return JSON.stringify([
    cwd,
    req.params['id'],
    req.get('x-qwen-client-id'),
    operationId,
  ]);
}

export function createRestoreProgressRegistry(registry: WorkspaceRegistry) {
  const active = new Map<
    string,
    () => { sample: RestoreProgress; workspaceCwd: string } | undefined
  >();
  return {
    start(
      req: Request,
      body: Record<string, unknown>,
      runtime: WorkspaceRuntime,
      sessionId: string,
      assertOpen?: () => void,
    ) {
      const key = operationKey(req, body['cwd'], body['operationId']);
      if (!key || body['cwd'] !== runtime.workspaceCwd || active.has(key))
        return undefined;
      let latest: RestoreProgress = { stage: 'preparing' };
      active.set(key, () => {
        if (
          registry.resolveWorkspaceCwd(runtime.workspaceCwd) !== runtime ||
          (!runtime.primary && !runtime.trusted)
        )
          return undefined;
        assertOpen?.();
        const owner = registry.resolveLiveSessionOwner(sessionId);
        return owner.kind === 'not_found' ||
          (owner.kind === 'found' && owner.runtime === runtime)
          ? { sample: latest, workspaceCwd: runtime.workspaceCwd }
          : undefined;
      });
      return {
        update(sample: RestoreProgress) {
          latest = sample;
        },
        clear() {
          active.delete(key);
        },
      };
    },
    read(req: Request) {
      const key = operationKey(req, req.query['cwd'], req.query['operationId']);
      try {
        return key ? active.get(key)?.() : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
