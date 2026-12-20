/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedSessionDurableRef } from './managed-session-records.js';

export function ref(kind: string, id: string): ManagedSessionDurableRef {
  return Object.freeze({
    resourceId: id,
    kind,
    schemaVersion: 1,
    byteLength: 2,
    digest: 'c'.repeat(64),
  });
}
