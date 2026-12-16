/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

/** The config fields the key contract reads. */
export interface HookContractConfig {
  type: string;
  command?: unknown;
  args?: unknown;
  argsForDisplay?: unknown;
  commandForDisplay?: unknown;
  commandText?: unknown;
  hasCustomPath?: boolean;
  url?: unknown;
  prompt?: unknown;
  id?: unknown;
  name?: unknown;
  timeout?: unknown;
}

/**
 * Stable management key:
 * `v1:<eventName>:<matcher || '*'>:<sha256(canonicalJson).slice(0, 16)>`.
 * The canonical JSON is fixed by the shared contract; field order matters.
 * Lifecycle-free so both the serve management surface and the ACP child
 * listing can compute it without crossing the serve/acp-integration boundary.
 */
export function computeHookKey(
  eventName: string,
  matcher: string | undefined,
  config: HookContractConfig,
): string {
  let canonical: string;
  switch (config.type) {
    case 'command': {
      const command = config.commandForDisplay ?? config.command;
      const args = config.argsForDisplay ?? config.args;
      canonical = JSON.stringify(
        Array.isArray(config.args)
          ? { type: 'command', command, args }
          : { type: 'command', command },
      );
      break;
    }
    case 'http':
      canonical = JSON.stringify({ type: 'http', url: config.url });
      break;
    case 'prompt':
      canonical = JSON.stringify({ type: 'prompt', prompt: config.prompt });
      break;
    case 'function':
      canonical = JSON.stringify({
        type: 'function',
        id: config.id ?? config.name ?? 'unknown',
      });
      break;
    default:
      canonical = JSON.stringify({ type: config.type });
  }
  const digest = createHash('sha256')
    .update(canonical)
    .digest('hex')
    .slice(0, 16);
  return `v1:${eventName}:${matcher || '*'}:${digest}`;
}
