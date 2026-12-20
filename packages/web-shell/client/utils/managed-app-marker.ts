/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function hasManagedAppMarker(): boolean {
  return (
    typeof document !== 'undefined' &&
    document
      .querySelector('meta[name="qwen-managed-app"]')
      ?.getAttribute('content') === 'true'
  );
}
