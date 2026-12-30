/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseAutoDiagnostics } from '@qwen-code/sdk/daemon';
import type { Response } from 'express';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../../workspace-registry.js';

export async function sendAutoDiagnostics(
  res: Response,
  sessionId: string,
  runtime: WorkspaceRuntime,
  workspaceRegistry: WorkspaceRegistry,
): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    runtime.generationGuard?.assertOpen();
    const initial = workspaceRegistry.resolveLiveSessionOwner(sessionId);
    if (initial.kind !== 'found' || initial.runtime !== runtime) {
      res.status(404).json({ autoDiagnostics: null });
      return;
    }
    if (runtime.trusted !== false) {
      const result =
        await runtime.bridge.getSessionAutoDiagnostics?.(sessionId);
      runtime.generationGuard?.assertOpen();
      const owner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
      if (owner.kind === 'found' && owner.runtime === runtime) {
        const autoDiagnostics = parseAutoDiagnostics(result, sessionId);
        if (autoDiagnostics) {
          res.json({ sessionId, autoDiagnostics });
          return;
        }
      }
    }
  } catch {
    // Child and transport errors can contain private configuration.
  }
  res.json({ sessionId, autoDiagnostics: null });
}
