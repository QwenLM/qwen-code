/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RefObject } from 'react';
import {
  resolveDaemonPrActionCancelSession,
  resolveDaemonPrActionCompactSession,
  type DaemonCompactCapableClient,
  type RunPrActionPrecompressInput,
} from '../../utils/pr-action-precompress';
import type { PrConflictBarSummary } from './pr-conflict-bar-state';
import type {
  PrConflictPreflightData,
  PrConflictPreflightFetcher,
} from './pr-conflict-preflight';

export interface TranscriptModelSwitchBlockLike {
  readonly kind?: string;
  readonly source?: string;
  readonly text?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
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
        block.source === 'model_change' ||
        block.text?.startsWith('Model switched: ') === true)
    ) {
      return true;
    }
    if (block.kind === 'assistant') {
      const meta = block.meta;
      if (meta?.['source'] === 'model_change') return true;
      if (
        meta?.['qwenDiscreteMessage'] === true ||
        meta?.['source'] === 'reasoning_effort_change' ||
        meta?.['source'] === 'chat_compression'
      ) {
        continue;
      }
      return false;
    }
    if (block.kind === 'user') {
      return false;
    }
  }
  return false;
}

interface WorkspaceConflictPreflightClient {
  readonly compactSession?: (
    sessionId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  readonly getGitConflictPreflight?: (options?: {
    sessionId?: string;
    baseRef?: string;
    signal?: AbortSignal;
  }) => Promise<PrConflictPreflightData>;
  readonly workspaceGitRemotes?: (cwd?: string) => Promise<{
    readonly available?: boolean;
    readonly remotes?: readonly {
      readonly name?: string;
      readonly fetchUrl?: string;
      readonly effectiveFetchUrl?: string;
    }[];
  }>;
}

export interface WorkspaceConflictPreflightCapableClient
  extends DaemonCompactCapableClient {
  readonly workspaceByCwd?: (
    workspaceCwd: string,
  ) => WorkspaceConflictPreflightClient;
}

interface WorkspaceSettingsLike {
  readonly settings: readonly {
    readonly key: string;
    readonly values: {
      readonly user?: unknown;
      readonly effective?: unknown;
    };
  }[];
}

interface RepositoryIdentity {
  readonly host: string;
  readonly path: string;
}

function normalizeRepositoryHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
}

function parsePullRequestRepository(
  prUrl: string,
): RepositoryIdentity | undefined {
  let parsed: URL;
  try {
    parsed = new URL(prUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/[1-9]\d*(?:\/|$)/.exec(
    parsed.pathname,
  );
  if (!match) return undefined;
  return {
    host: normalizeRepositoryHost(parsed.hostname),
    path: `${match[1]}/${match[2]}`.toLowerCase(),
  };
}

function parseRemoteRepository(rawUrl: string): RepositoryIdentity | undefined {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  let host: string;
  let pathname: string;
  const scpLike = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (scpLike && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    host = scpLike[1]!;
    pathname = scpLike[2]!;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) {
      return undefined;
    }
    host = parsed.hostname;
    try {
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      pathname = parsed.pathname;
    }
  }
  const normalizedPath = pathname
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length < 2) return undefined;
  return {
    host: normalizeRepositoryHost(host),
    path: segments.join('/').toLowerCase(),
  };
}

async function buildBaseRefCandidates(
  workspaceClient: WorkspaceConflictPreflightClient,
  request: Parameters<PrConflictPreflightFetcher>[0],
): Promise<string[] | null> {
  const baseRef = request.baseRef?.trim();
  if (!baseRef) return null;
  const prRepository = parsePullRequestRepository(request.prUrl);
  if (
    !prRepository ||
    typeof workspaceClient.workspaceGitRemotes !== 'function'
  ) {
    return null;
  }
  let remoteResult;
  try {
    remoteResult = await workspaceClient.workspaceGitRemotes(
      request.workspaceCwd,
    );
  } catch {
    return null;
  }
  if (!remoteResult || remoteResult.available === false) return null;
  const candidates: string[] = [];
  for (const remote of remoteResult.remotes ?? []) {
    const name = remote?.name?.trim();
    if (
      !name ||
      name.includes('..') ||
      !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)
    ) {
      continue;
    }
    const preferredFetchUrl =
      typeof remote?.effectiveFetchUrl === 'string' &&
      remote.effectiveFetchUrl.trim()
        ? remote.effectiveFetchUrl
        : remote?.fetchUrl;
    const matched = (() => {
      if (typeof preferredFetchUrl !== 'string') return false;
      const remoteRepository = parseRemoteRepository(preferredFetchUrl);
      return (
        remoteRepository !== undefined &&
        remoteRepository.host === prRepository.host &&
        remoteRepository.path === prRepository.path
      );
    })();
    if (!matched) continue;
    candidates.push(`refs/remotes/${name}/${baseRef}`);
  }
  return candidates.length > 0 ? candidates : null;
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
    const candidates = await buildBaseRefCandidates(workspaceClient, request);
    if (!candidates) return null;
    for (const baseRef of candidates) {
      if (request.signal?.aborted) return null;
      let result: Awaited<
        ReturnType<typeof workspaceClient.getGitConflictPreflight>
      >;
      try {
        result = await workspaceClient.getGitConflictPreflight({
          sessionId: request.sessionId,
          baseRef,
          ...(request.signal ? { signal: request.signal } : {}),
        });
      } catch {
        if (request.signal?.aborted) return null;
        continue;
      }
      if (!result || typeof result !== 'object') {
        continue;
      }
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
  const exactTotal =
    typeof preflight.totalConflictedFiles === 'number' &&
    Number.isSafeInteger(preflight.totalConflictedFiles) &&
    preflight.totalConflictedFiles >= (preflight.conflictedFiles?.length ?? 0)
      ? preflight.totalConflictedFiles
      : undefined;
  const conflictingFileCount =
    preflight.status === 'conflicting'
      ? (exactTotal ?? preflight.conflictedFiles?.length)
      : undefined;
  const truncated =
    preflight.status === 'conflicting' &&
    exactTotal === undefined &&
    preflight.truncated === true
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
  const autoCompressEntry = settings?.settings.find(
    (item) => item.key === 'autofixPr.autoCompressBeforeRound',
  );
  const autoCompressEnabled =
    (autoCompressEntry?.values.user ?? autoCompressEntry?.values.effective) ===
    true;
  if (!autoCompressEnabled) return undefined;
  const entry = settings?.settings.find(
    (item) => item.key === 'autofixPr.autoCompressContextRatio',
  );
  const configured = entry?.values.user ?? entry?.values.effective;
  return typeof configured === 'number' && Number.isFinite(configured)
    ? configured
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
  const cancelSession = resolveDaemonPrActionCancelSession(client);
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
    ...(cancelSession ? { cancelSession } : {}),
  };
}
