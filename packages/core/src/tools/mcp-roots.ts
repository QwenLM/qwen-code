/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Client } from '@modelcontextprotocol/client';
import type {
  Unsubscribe,
  WorkspaceContext,
} from '../utils/workspaceContext.js';

/**
 * Registers MCP `roots` capability with `listChanged: true`, installs the
 * `roots/list` handler, and subscribes to `workspaceContext` directory changes
 * to emit `notifications/roots/list_changed`.
 *
 * Returns an idempotent unsubscribe handle that also fires when `client.onclose`
 * triggers, while preserving any existing `client.onclose` chain.
 */
export function bindWorkspaceRoots(
  client: Client,
  workspaceContext: WorkspaceContext,
): Unsubscribe {
  client.registerCapabilities({
    roots: {
      listChanged: true,
    },
  });

  client.setRequestHandler('roots/list', async () => {
    const roots = [];
    for (const dir of workspaceContext.getDirectories()) {
      roots.push({
        uri: pathToFileURL(dir).toString(),
        name: basename(dir),
      });
    }
    return {
      roots,
    };
  });

  let disposed = false;
  let unlistenDirectories: Unsubscribe | undefined;

  const previousOnClose = client.onclose;
  const handleClose = () => {
    try {
      previousOnClose?.();
    } finally {
      unsubscribe();
    }
  };

  const unsubscribe: Unsubscribe = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    const unlisten = unlistenDirectories;
    unlistenDirectories = undefined;
    unlisten?.();
    if (client.onclose === handleClose) {
      client.onclose = previousOnClose;
    }
  };

  if (typeof workspaceContext.onDirectoriesChanged === 'function') {
    const rawUnsubscribe = workspaceContext.onDirectoriesChanged(async () => {
      if (disposed) {
        return;
      }
      try {
        await client.notification({
          method: 'notifications/roots/list_changed',
        });
      } catch {
        unsubscribe();
      }
    });
    if (disposed) {
      rawUnsubscribe();
    } else {
      unlistenDirectories = rawUnsubscribe;
    }
  }

  client.onclose = handleClose;

  return unsubscribe;
}
