/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ServeSessionContextRequestsStatus } from '@qwen-code/acp-bridge/status';

export function makeStubContextRequestsStatus(
  sessionId: string,
  enabled = false,
): ServeSessionContextRequestsStatus {
  return {
    v: 1,
    sessionId,
    available: true,
    enabled,
    captureBoundary: 'pre_provider_adapter',
    limits: {
      maxRequests: 12,
      maxEntriesPerRequest: 80,
      maxPreviewChars: 240,
      maxSessionBytes: 262144,
    },
    truncated: false,
    estimatedMemoryBytes: 0,
    requests: [],
    compressions: [],
  };
}
