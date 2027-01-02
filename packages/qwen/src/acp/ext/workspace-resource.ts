/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import type { WorkspaceResourceResult } from '@qwen-code/acp-protocol/child/families/lifecycle.js';

// cpuUsage() and memoryUsage() can throw in restricted containers.
function read<T>(sample: () => T): T | undefined {
  try {
    return sample();
  } catch {
    return undefined;
  }
}

/** CPU is averaged over the window since the previous successful poll. */
export function createWorkspaceResourceHandler(): (params?: {
  cwd: string;
}) => WorkspaceResourceResult {
  const cores = os.availableParallelism();
  let previous = read(() => process.cpuUsage());
  let previousAt = Date.now();
  return () => {
    const now = Date.now();
    const current = read(() => process.cpuUsage());
    let cpuPercent = 0;
    if (previous && current && now > previousAt) {
      const usedUs =
        current.user - previous.user + (current.system - previous.system);
      const windowUs = (now - previousAt) * 1000;
      cpuPercent = Math.min(
        100,
        Math.max(0, ((usedUs / windowUs) * 100) / cores),
      );
    }
    if (current) {
      previous = current;
      previousAt = now;
    }
    return {
      rssBytes: read(() => process.memoryUsage().rss) ?? 0,
      cpuPercent,
    };
  };
}
