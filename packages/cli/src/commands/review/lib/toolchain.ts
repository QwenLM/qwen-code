/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BuildTestReport, CommandResult } from '../build-test.js';
import type { CommandKind } from './sandboxed-exec.js';

export interface ToolchainRunArgs {
  root: string;
  changedFiles: string[];
  /**
   * The old paths of the files the diff renames (the plan's `renameFrom`).
   * `changedFiles` names a rename by its new path only, and what imported the
   * old one is no longer in any import graph — so a rename runs every suite
   * whole (`relatedTests`). Undefined is none.
   */
  renamedFrom?: string[];
  timeout: number;
  /**
   * Gates the adapter's dependency-acquisition step — `npm ci`, or pnpm for a
   * pnpm lockfile, today.
   */
  install: boolean;
  buildOnly?: boolean;
  /**
   * Whole-call wall-clock budget in seconds, measured from the top of the
   * call — undefined leaves the adapter its default (what the shell tool's
   * hard 600s ceiling leaves usable, floored at one per-command deadline).
   */
  budget?: number;
  /**
   * The report a `--resume` call continues: its install and build are reused
   * as-is, and the continuation runs the suites it killed on a
   * budget-shortened deadline FIRST (their provisional results are replaced),
   * then the suites it could not reach at all. Undefined is a fresh run,
   * which is every call that is not a continuation.
   */
  previous?: BuildTestReport;
  /**
   * Optional override for checking whether dependency installation is complete
   * inside the execution environment. Used by the microVM bridge so install
   * verification checks the guest-side workspace marker instead of the host
   * worktree (which is never mounted read-write into the guest).
   */
  installComplete?: () => boolean;
  /**
   * When true (shared-kernel container/bwrap runs where only `kind: 'install'`
   * gets network egress), acquire dependencies online without executing PR or
   * dependency hooks (npm: `npm ci --ignore-scripts` with stripped manifest
   * `scripts`; pnpm: `corepack pnpm fetch --ignore-scripts --ignore-pnpmfile`)
   * and then run hooks offline under `kind: 'build'` (`npm rebuild` +
   * `npm run prepare --if-present`, or `corepack pnpm install --frozen-lockfile
   * --offline`), so reviewed code never executes with network access.
   */
  isolateInstallScriptsOffline?: boolean;
  /**
   * Optional in-sandbox store path (e.g. `/qwen-review-pnpm/store`) shared
   * between online `pnpm fetch` (Phase 1) and offline `pnpm install --offline`
   * (Phase 2) inside a per-run host-owned staging directory deleted in
   * `finally`.
   */
  pnpmStoreDir?: string;
  /**
   * Set when a sandboxed two-phase pnpm install requires a per-run host
   * staging directory but creating it failed (e.g. unwritable/missing
   * `TMPDIR`). Causes `npm-toolchain` to refuse fail-closed BEFORE online
   * Phase 1 when an install is needed (R2-4), while already-installed trees
   * still proceed to build and test.
   */
  pnpmStageUnavailableReason?: string;
  /**
   * `kind` decides the containment policy when the reviewed repository's
   * commands run sandboxed (#9556): only an install is given the network.
   * Optional, and it defaults to the RESTRICTIVE side, so an adapter that
   * does not pass it cannot silently grant egress.
   */
  exec: (
    command: string,
    cwd: string,
    timeoutMs: number,
    kind?: CommandKind,
  ) => CommandResult;
}

export interface ReviewToolchainAdapter {
  applies(root: string): boolean;
  run(args: ToolchainRunArgs): BuildTestReport;
}

export interface ToolchainSelection {
  /** The single adapter that applies, or null when zero or several do. */
  adapter: ReviewToolchainAdapter | null;
  /**
   * Every adapter whose applies() held — walked once here, reused by the
   * caller for the ambiguity note instead of re-walking the trees.
   */
  applicable: readonly ReviewToolchainAdapter[];
}

export function selectToolchainAdapter(
  root: string,
  adapters: readonly ReviewToolchainAdapter[],
): ToolchainSelection {
  const applicable = adapters.filter((adapter) => adapter.applies(root));
  return {
    adapter: applicable.length === 1 ? applicable[0] : null,
    applicable,
  };
}
