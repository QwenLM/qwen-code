/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  isPathWithinRoot,
  resolveWorkspacePath,
} from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import { requestDaemon } from '../child-protocol.js';

export interface AccessScope {
  target: string;
  root: string;
  generation?: string;
}

export async function resolveAccessScope(
  client: Pick<AgentSideConnection, 'extMethod'>,
  sessionId: string,
  target: string,
  allowMissingFile: boolean,
): Promise<AccessScope | undefined> {
  if (!path.isAbsolute(target)) return;
  try {
    const canonical = resolveWorkspacePath(target);
    const stats = statSync(canonical, { throwIfNoEntry: false });
    if (!stats && !allowMissingFile) return;
    const directory = stats?.isDirectory()
      ? canonical
      : path.dirname(canonical);
    const { root, generation } = await requestDaemon(
      client,
      SERVE_CONTROL_EXT_METHODS.resolveSessionAccess,
      { callerSessionId: sessionId, directory },
    );
    if (
      generation !== undefined &&
      (typeof generation !== 'string' || !generation)
    ) {
      return;
    }
    if (
      typeof root !== 'string' ||
      !path.isAbsolute(root) ||
      root === path.parse(root).root ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(root) ||
      (generation === undefined && root !== directory) ||
      !isPathWithinRoot(directory, root) ||
      resolveWorkspacePath(target) !== canonical ||
      resolveWorkspacePath(root) !== root
    ) {
      return;
    }
    const creatingParent = !stats && generation === undefined;
    const isDirectory = statSync(root, {
      throwIfNoEntry: false,
    })?.isDirectory();
    if (!(isDirectory ?? creatingParent)) return;
    return { target, root, generation };
  } catch {
    // Unresolvable paths and older daemons keep the one-time prompt.
    return;
  }
}

export function hasSessionAccess(
  grants: ReadonlyMap<string, string | undefined>,
  scope: AccessScope,
): boolean {
  if (scope.generation) return grants.get(scope.root) === scope.generation;
  for (const [root, generation] of grants) {
    if (!generation && isPathWithinRoot(scope.root, root)) return true;
  }
  return false;
}
