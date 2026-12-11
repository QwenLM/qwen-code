/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const PENDING_COMPILE_CACHE_ENV = 'QWEN_CODE_PENDING_COMPILE_CACHE';

/**
 * Mirrors the launcher gate in scripts/cli-entry.js: only a cache this call
 * actually enabled may be handed to spawned children, and an explicit
 * NODE_COMPILE_CACHE always wins. Takes the probe result rather than the
 * node:module namespace because the repo's oldest @types/node does not model
 * enableCompileCache at all.
 */
export function publishEntryCompileCache(
  compileCache: { status?: number; directory?: string } | undefined,
  enabledStatus: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (
    !env['NODE_COMPILE_CACHE'] &&
    enabledStatus !== undefined &&
    compileCache?.status === enabledStatus &&
    compileCache.directory
  ) {
    env[PENDING_COMPILE_CACHE_ENV] = compileCache.directory;
  }
}

export function publishPendingCompileCache(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const pendingDirectory = env[PENDING_COMPILE_CACHE_ENV];
  delete env[PENDING_COMPILE_CACHE_ENV];
  if (
    pendingDirectory &&
    !env['NODE_COMPILE_CACHE'] &&
    env['NODE_DISABLE_COMPILE_CACHE'] !== '1'
  ) {
    env['NODE_COMPILE_CACHE'] = pendingDirectory;
  }
}
