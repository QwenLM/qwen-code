/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { ExtensionIdentity } from './extension-store.js';

export function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function resolveBatchExtensionIdentities(
  names: readonly string[],
  extensions: readonly ExtensionIdentity[],
): ExtensionIdentity[] {
  const loadedByName = new Map(
    extensions.map((extension) => [extension.name.toLowerCase(), extension]),
  );
  return names.map((name) => {
    const loaded = loadedByName.get(name.toLowerCase());
    return loaded
      ? { id: loaded.id, name: loaded.name }
      : { id: hashValue(name.toLowerCase()), name };
  });
}
