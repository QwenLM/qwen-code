/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';

type ReadItem = NonNullable<DaemonSessionActions['getContextUsageItem']>;
type ReadMessages = NonNullable<
  DaemonSessionActions['getContextUsageMessages']
>;

interface ContextUsageSession {
  contextUsageItem(opts: Parameters<ReadItem>[0]): ReturnType<ReadItem>;
  contextUsageMessages(
    opts?: Parameters<ReadMessages>[0],
  ): ReturnType<ReadMessages>;
}

interface ContextUsageInspectionDeps {
  getSession: () => ContextUsageSession | null | undefined;
  getCapabilities: () => { features: string[] } | undefined;
  withTimeout: <T>(promise: Promise<T>, message: string) => Promise<T>;
}

export function createContextUsageInspectionActions(
  deps: ContextUsageInspectionDeps,
): {
  getContextUsageItem: ReadItem;
  getContextUsageMessages: ReadMessages;
} {
  return {
    getContextUsageItem: async (opts) => {
      const session = deps.getSession();
      if (!session) throw new Error('Daemon session is not connected');
      const features = deps.getCapabilities()?.features;
      if (!features?.includes('session_context_usage_content')) {
        throw new Error('Context inspection is not supported');
      }
      if (
        (opts.category === 'messages' || opts.snapshotRevision !== undefined) &&
        !features.includes('session_context_usage_messages')
      ) {
        throw new Error('Context messages inspection is not supported');
      }
      return deps.withTimeout(
        session.contextUsageItem(opts),
        'Load context usage item timed out',
      );
    },
    getContextUsageMessages: async (opts) => {
      const session = deps.getSession();
      if (!session) throw new Error('Daemon session is not connected');
      if (
        !deps
          .getCapabilities()
          ?.features.includes('session_context_usage_messages')
      ) {
        throw new Error('Context messages inspection is not supported');
      }
      return deps.withTimeout(
        session.contextUsageMessages(opts),
        'Load context messages timed out',
      );
    },
  };
}
