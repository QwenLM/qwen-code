/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkspaceMcpRestartEntryIndex } from './families/mcp.js';

export function normalizeMcpEndpointUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function isMcpEndpointId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function parseMcpRestartSelector(
  params: Record<string, unknown>,
  trustedParent: boolean,
): WorkspaceMcpRestartEntryIndex | { endpointId: string } | undefined | null {
  const index = params['entryIndex'];
  if (index === undefined || index === 'configured' || index === '*') {
    return index;
  }
  if (typeof index === 'number' && Number.isInteger(index) && index >= 0) {
    return index;
  }
  const endpointId = params['endpointId'];
  if (index === 'endpoint' && trustedParent && isMcpEndpointId(endpointId)) {
    return { endpointId };
  }
  return null;
}
