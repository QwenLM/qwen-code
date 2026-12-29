/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { normalizeMcpEndpointUrl } from '@qwen-code/acp-protocol/child/mcp-endpoint.js';

export function mcpEndpointId(config?: {
  httpUrl?: unknown;
  url?: unknown;
}): string | undefined {
  const raw = config?.httpUrl ?? config?.url;
  const endpoint = normalizeMcpEndpointUrl(
    typeof raw === 'string' ? raw : undefined,
  );
  return endpoint
    ? createHash('sha256').update(endpoint).digest('hex')
    : undefined;
}
