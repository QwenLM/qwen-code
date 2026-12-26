/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeConversationDirectoryExpectation } from '../bridgeTypes.js';
import {
  DAEMON_OWNED_STANDALONE_CREATION_KEY,
  SESSION_SOURCE_META_KEY,
} from './session-source.js';

export function sessionSourceRequestMeta(
  sourceType: string | undefined,
  sourceId: string | undefined,
  daemonOwnedStandaloneCreation = false,
): Record<string, unknown> {
  return sourceType
    ? {
        [SESSION_SOURCE_META_KEY]: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
          ...(daemonOwnedStandaloneCreation
            ? { [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true }
            : {}),
        },
      }
    : {};
}

export function sameConversationDirectoryExpectation(
  left: BridgeConversationDirectoryExpectation,
  right: BridgeConversationDirectoryExpectation,
): boolean {
  return (
    left.canonicalSessionId === right.canonicalSessionId &&
    left.root.canonicalPath === right.root.canonicalPath &&
    left.root.device === right.root.device &&
    left.root.inode === right.root.inode &&
    left.child.name === right.child.name &&
    left.child.canonicalPath === right.child.canonicalPath &&
    left.child.device === right.child.device &&
    left.child.inode === right.child.inode
  );
}
