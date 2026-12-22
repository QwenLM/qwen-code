/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RefObject } from 'react';
import {
  resolveDaemonPrActionCompactSession,
  type DaemonCompactCapableClient,
  type RunPrActionPrecompressInput,
} from '../../utils/pr-action-precompress';
import type { PrConflictBarSummary } from './pr-conflict-bar-state';
import type {
  PrConflictPreflightData,
  PrConflictPreflightFetcher,
} from './PrSuggestions';

export interface TranscriptModelSwitchBlockLike {
  readonly kind?: string;
  readonly source?: string;
  readonly text?: string;
}

export function hasModelSwitchSinceLastTurn(
  blocks: readonly TranscriptModelSwitchBlockLike[],
): boolean {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    if (!block) continue;
    if (
      block.kind === 'status' &&
      (block.source === 'model_switch_summary' ||
        block.text?.startsWith('Model switched: ') === true)
    ) {
      return true;
    }
    if (block.kind === 'user' || block.kind === 'assistant') {
      return false;
    }
  }
  return false;
}

export interface WorkspaceConflictPreflightCapableClient
  extends DaemonCompactCapableClient {
  readonly workspaceByCwd?: (workspaceCwd: string) => {
    readonly compactSession?: (
      sessionId: string,
      options?: { signal?: AbortSignal },
    ) => Promise<unknown>;
    readonly getGitConflictPreflight?: (options?: {
      sessionId?: string;
      baseRef?: string;
      signal?: AbortSignal;
    }) => Promise<PrConflictPreflightData>;
  };
}

interface WorkspaceSettingsLike {
  readonly settings: readonly {
    readonly key: string;
    readonly values: { readonly effective?: unknown };
  }[];
}

function buildBaseRefCandidates(
  rawBaseRef: string | undefined,
): Array<string | undefined> {
  const trimmed = rawBaseRef?.trim();
  if (!trimmed) return [undefined];
  if (trimmed.startsWith('origin/') || trimmed.startsWith('refs/')) {
    return [trimmed];
  }
  return [`origin/${trimmed}`, trimmed];
}

/**
 * Create a fail-open conflict preflight fetcher backed by the active daemon
 * client's `GET /workspaces/:workspace/git/conflict-preflight` route.
 */
export function createWorkspaceConflictPreflightFetcher(
  clientRef: RefObject<WorkspaceConflictPreflightCapableClient | undefined>,
): PrConflictPreflightFetcher {
  return async (request) => {
    const workspaceClient = clientRef.current?.workspaceByCwd?.(
      request.workspaceCwd,
    );
    if (!workspaceClient?.getGitConflictPreflight) return null;
    const candidates = buildBaseRefCandidates(request.baseRef);
    for (const baseRef of candidates) {
      if (request.signal?.aborted) return null;
      const result = await workspaceClient.getGitConflictPreflight({
        sessionId: request.sessionId,
        ...(baseRef ? { baseRef } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      });
      if (
        result.status !== 'unavailable' ||
        result.reason !== 'base_ref_not_found'
      ) {
        return result;
      }
    }
    return null;
  };
}

export function buildConflictBarSummaryFromPreflight(
  preflight: PrConflictPreflightData | undefined,
): PrConflictBarSummary | undefined {
  if (!preflight) return undefined;
  const conflictingFileCount =
    preflight.status === 'conflicting'
      ? (preflight.totalConflictedFiles ?? preflight.conflictedFiles?.length)
      : undefined;
  const truncated =
    preflight.status === 'conflicting' && preflight.truncated === true
      ? true
      : undefined;
  const behindCount =
    typeof preflight.behindCount === 'number' &&
    Number.isFinite(preflight.behindCount) &&
    preflight.behindCount > 0
      ? Math.floor(preflight.behindCount)
      : undefined;
  const shallowUnrelatedHistories =
    preflight.status === 'unavailable' &&
    preflight.reason === 'shallow_unrelated_histories'
      ? true
      : undefined;

  if (
    conflictingFileCount === undefined &&
    behindCount === undefined &&
    shallowUnrelatedHistories === undefined
  ) {
    return undefined;
  }
  return {
    ...(conflictingFileCount !== undefined ? { conflictingFileCount } : {}),
    ...(truncated ? { truncated } : {}),
    ...(behindCount !== undefined ? { behindCount } : {}),
    ...(shallowUnrelatedHistories ? { shallowUnrelatedHistories } : {}),
  };
}

function readConfiguredPrecompressRatio(
  settings: WorkspaceSettingsLike | undefined,
): number | undefined {
  const entry = settings?.settings.find(
    (item) => item.key === 'autofixPr.autoCompressContextRatio',
  );
  const effective = entry?.values.effective;
  return typeof effective === 'number' && Number.isFinite(effective)
    ? effective
    : undefined;
}

export function buildPrSuggestionPrecompressInput(args: {
  readonly clientRef: RefObject<
    WorkspaceConflictPreflightCapableClient | undefined
  >;
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
  readonly sessionIdle?: boolean;
  readonly tokenCount?: number;
  readonly contextWindow?: number;
  readonly modelSwitchedSinceLastTurn?: boolean;
  readonly settings?: WorkspaceSettingsLike;
}): RunPrActionPrecompressInput | undefined {
  if (!args.sessionId) return undefined;
  const client = args.clientRef.current;
  const compactSession = resolveDaemonPrActionCompactSession(
    client,
    args.workspaceCwd,
  );
  if (!compactSession) return undefined;
  const threshold = readConfiguredPrecompressRatio(args.settings);
  return {
    sessionId: args.sessionId,
    workspaceCwd: args.workspaceCwd,
    ...(args.sessionIdle !== undefined
      ? { sessionIdle: args.sessionIdle }
      : {}),
    tokenCount: args.tokenCount,
    contextWindow: args.contextWindow,
    modelSwitchedSinceLastTurn: args.modelSwitchedSinceLastTurn,
    ...(threshold !== undefined ? { threshold } : {}),
    compactSession,
  };
}
