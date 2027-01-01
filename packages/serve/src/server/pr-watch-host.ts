/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Normalise a host for the allowed-host comparison: lowercase, no `www.`. */
export function normalizeWatchHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}
