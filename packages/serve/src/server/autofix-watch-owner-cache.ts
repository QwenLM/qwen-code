/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutofixRoundOwner } from './autofix-concurrency-gate.js';
import {
  defaultPrWatchDir,
  type AutofixWatchOwner,
  type PrWatchIdentity,
} from './pr-watch-store.js';

const nativeOwnerCache = new Map<string, AutofixWatchOwner>();

function currentIntentDir(): string {
  return `${defaultPrWatchDir()}-autofix`;
}

export function cacheAutofixWatchOwner(
  dir: string,
  pr: PrWatchIdentity,
  owner: AutofixWatchOwner | undefined,
) {
  const prKey = `${pr.host}/${pr.repo}#${pr.number}`.toLowerCase();
  const key = `${dir}\0${prKey}`;
  if (!owner || owner.disabled) nativeOwnerCache.delete(key);
  else nativeOwnerCache.set(key, { ...owner });
}

export function pruneAutofixWatchOwnerCache(
  prefix: string,
  seen: ReadonlySet<string>,
) {
  for (const key of [...nativeOwnerCache.keys()]) {
    if (key.startsWith(prefix) && !seen.has(key)) {
      nativeOwnerCache.delete(key);
    }
  }
}

export function peekRegisteredAutofixOwner(
  prKey: string,
): AutofixRoundOwner | undefined {
  const owner = nativeOwnerCache.get(`${currentIntentDir()}\0${prKey}`);
  if (!owner || owner.disabled) return undefined;
  return {
    workspaceId: owner.workspaceId,
    sessionId: owner.sessionId,
    task: owner.task,
    scheduler: 'native',
  };
}
