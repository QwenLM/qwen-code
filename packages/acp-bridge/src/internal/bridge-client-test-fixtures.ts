/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BridgeClient } from '../bridgeClient.js';
import type {
  BridgeOptions,
  ExternalToolGuardHandler,
} from '../bridgeOptions.js';
import type { BridgeFileSystem } from '../bridgeFileSystem.js';

/**
 * Minimal-stub constructor for a `BridgeClient` whose only purpose is
 * to exercise `writeTextFile` / `readTextFile`. The 5 callback args
 * before `fileSystem` are filled with thrower-defaults so any test
 * that accidentally hits the permission path (instead of the fs path)
 * fails loudly instead of silently. F3 Commit 3 replaced the pre-F3
 * `registerPending` + `rollbackPending` callbacks with a single
 * `MultiClientPermissionMediator` reference; the test stub provides
 * a thrower-Mediator that fails any unexpected `request()` /
 * `vote()` / `forgetSession()` call.
 */
export function makeClient(
  fileSystem?: BridgeFileSystem,
  managedGuard?: {
    resolveEntry: (sessionId?: string) => unknown;
    ownsSession?: (sessionId: string) => boolean;
    handler: ExternalToolGuardHandler;
  },
  currentSessionTask?: {
    resolveEntry: (sessionId?: string) => unknown;
    ownsSession?: (sessionId: string) => boolean;
    updateWatch?: BridgeOptions['onUpdateAutofixWatch'];
    handler: NonNullable<BridgeOptions['onCreateCurrentSessionScheduledTask']>;
  },
): BridgeClient {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run in fs-path tests');
  };
  const throwerMediator = { request: noPermissionFlow } as never;
  return new BridgeClient(
    (managedGuard?.resolveEntry ??
      currentSessionTask?.resolveEntry ??
      noPermissionFlow) as never, // resolveEntry
    noPermissionFlow as never, // resolvePendingRestoreEvents
    throwerMediator, // mediator (F3 Commit 3)
    0, // permissionTimeoutMs (disabled)
    Infinity, // maxPendingPerSession (disabled)
    fileSystem,
    undefined,
    undefined,
    undefined,
    managedGuard?.ownsSession ??
      currentSessionTask?.ownsSession ??
      (() => true),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    managedGuard?.handler,
    undefined,
    undefined,
    undefined,
    currentSessionTask?.handler,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    currentSessionTask?.updateWatch,
  );
}
