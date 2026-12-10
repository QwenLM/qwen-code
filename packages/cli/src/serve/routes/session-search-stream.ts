/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Application, Request, Response } from 'express';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { runWithConcurrency } from '../concurrency.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { ArtifactLibraryStream } from '../server/artifact-library-stream.js';
import {
  isBridgeSessionRetirementFenced,
  listWorkspaceSessionsForResponse,
  searchWorkspaceSessionsForResponse,
} from '../server/session-list.js';
import { resolveRuntimeWorktreeRootSetting } from '../server/worktree-root.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

const QUERY_MAX_LENGTH = 200;
const MAX_RESULTS_LIMIT = 50;
const MAX_REQUESTED_WORKSPACES = 64;
/**
 * Workspaces whose transcripts are scanned at once. Each helper also caps its
 * own threads below, so the worst case is 18 native workers rather than the
 * 96 that six concurrent default-thread helpers used to spawn.
 */
const WORKSPACE_CONCURRENCY = 3;
const HELPER_THREADS = 6;
/**
 * Catalog paging is cheap cached I/O, not disk scanning, so it overlaps more
 * widely than the content phase; serialising it dominated the warm-cache
 * latency in measurement.
 */
const METADATA_CONCURRENCY = 6;
const METADATA_PAGE_SIZE = 100;

export interface RegisterSessionSearchStreamRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  daemonLog?: DaemonLogger;
  sseAdmissionCaps?: SseAdmissionCaps;
}

interface SearchTarget {
  runtime: WorkspaceRuntime;
  displayName?: string;
}

type TargetResolution =
  | { kind: 'ok'; target: SearchTarget }
  | { kind: 'error'; selector: string; code: string; message: string };

/**
 * Mirrors the Web Shell's `sessionMatchesGitQuery` plus title/id matching, so
 * the server-side metadata phase finds exactly what the browser used to find
 * by paging every workspace itself. `needle` is already lowercased.
 */
export function sessionMatchesMetadata(
  session: DaemonSessionSummary,
  needle: string,
): boolean {
  if (
    session.displayName?.toLowerCase().includes(needle) ||
    session.sessionId.toLowerCase().includes(needle)
  ) {
    return true;
  }
  const matchesNumber = (value: number): boolean =>
    needle === String(value) || needle === `#${value}`;
  for (const pr of session.prs ?? []) {
    if (matchesNumber(pr.number)) return true;
    if ((pr.issues ?? []).some((issue) => matchesNumber(issue.number))) {
      return true;
    }
  }
  return [
    session.branch?.name,
    session.worktree?.branch,
    session.worktree?.slug,
  ].some(
    (candidate) =>
      candidate !== undefined && candidate.toLowerCase().includes(needle),
  );
}

function classifyEntry(entry: WorkspaceEntry | undefined): TargetResolution {
  if (!entry || entry.internal) {
    return {
      kind: 'error',
      selector: entry?.workspaceCwd ?? '',
      code: 'workspace_not_found',
      message: 'Workspace is not registered.',
    };
  }
  if (entry.state !== 'active' || !entry.current) {
    return {
      kind: 'error',
      selector: entry.workspaceCwd,
      code: 'workspace_unavailable',
      message: `Workspace runtime is ${entry.state}.`,
    };
  }
  const runtime = entry.current.runtime;
  // A read-only secondary may inspect its own persisted store; an untrusted
  // workspace may not be searched at all, primary included — same rule the
  // per-workspace search route applies. Neither ever falls back to primary.
  if (!runtime.trusted) {
    return {
      kind: 'error',
      selector: entry.workspaceCwd,
      code: 'untrusted_workspace',
      message: 'Workspace is not trusted.',
    };
  }
  return {
    kind: 'ok',
    target: {
      runtime,
      ...(entry.displayName !== undefined
        ? { displayName: entry.displayName }
        : {}),
    },
  };
}

function resolveTargets(
  registry: WorkspaceRegistry,
  requested: readonly string[] | undefined,
): TargetResolution[] {
  if (requested === undefined) {
    return registry
      .listAllEntries()
      .filter((entry) => !entry.internal && entry.state === 'active')
      .map((entry) => classifyEntry(entry));
  }
  return requested.map((selector) => {
    const entry =
      registry.getEntryByWorkspaceId(selector) ??
      (path.isAbsolute(selector)
        ? registry.getEntryByWorkspaceCwd(selector)
        : undefined);
    const resolved = classifyEntry(entry);
    return resolved.kind === 'error' ? { ...resolved, selector } : resolved;
  });
}

interface StreamRequestBody {
  q?: unknown;
  workspaces?: unknown;
  maxResults?: unknown;
}

function parseBody(
  body: StreamRequestBody,
  res: Response,
): { q: string; workspaces?: string[]; maxResults?: number } | undefined {
  const q = typeof body.q === 'string' ? body.q.trim() : '';
  if (q.length === 0 || q.length > QUERY_MAX_LENGTH) {
    res.status(400).json({
      error: `\`q\` must be a non-empty string of at most ${QUERY_MAX_LENGTH} characters`,
      code: 'invalid_search_query',
    });
    return undefined;
  }
  let workspaces: string[] | undefined;
  if (body.workspaces !== undefined) {
    if (
      !Array.isArray(body.workspaces) ||
      body.workspaces.length === 0 ||
      body.workspaces.length > MAX_REQUESTED_WORKSPACES ||
      !body.workspaces.every((entry) => typeof entry === 'string')
    ) {
      res.status(400).json({
        error: `\`workspaces\` must be 1–${MAX_REQUESTED_WORKSPACES} workspace ids or absolute paths`,
        code: 'invalid_search_workspaces',
      });
      return undefined;
    }
    workspaces = body.workspaces as string[];
  }
  let maxResults: number | undefined;
  if (body.maxResults !== undefined) {
    const parsed =
      typeof body.maxResults === 'number' ? body.maxResults : Number.NaN;
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_RESULTS_LIMIT
    ) {
      res.status(400).json({
        error: `\`maxResults\` must be an integer between 1 and ${MAX_RESULTS_LIMIT}`,
        code: 'invalid_search_max_results',
      });
      return undefined;
    }
    maxResults = parsed;
  }
  return {
    q,
    ...(workspaces ? { workspaces } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
  };
}

/**
 * Cross-workspace session search over one SSE connection.
 *
 * Ownership: process-global route (no `:workspace` param), but every workspace
 * it touches is resolved to its own registered runtime and authorized there.
 * Unknown, untrusted, draining, transitioning, blocked, and removed workspaces
 * are reported per workspace and never served from the primary runtime.
 * Sidecar writes follow `runtime.trusted`, exactly like the per-workspace
 * search route.
 */
export function registerSessionSearchStreamRoutes(
  app: Application,
  deps: RegisterSessionSearchStreamRoutesDeps,
): void {
  const { workspaceRegistry } = deps;

  app.post('/sessions/search/stream', async (req: Request, res: Response) => {
    const parsed = parseBody((req.body ?? {}) as StreamRequestBody, res);
    if (!parsed) return;
    const needle = parsed.q.toLowerCase();
    const resolutions = resolveTargets(workspaceRegistry, parsed.workspaces);
    const targets: SearchTarget[] = resolutions.flatMap((resolution) =>
      resolution.kind === 'ok' ? [resolution.target] : [],
    );

    if (
      !checkSseAdmission({
        surface: 'sessionSearch',
        req,
        res,
        caps: deps.sseAdmissionCaps,
        daemonLog: deps.daemonLog,
      })
    ) {
      return;
    }
    countSseStream('sessionSearch', req, res);

    const controller = new AbortController();
    const stream = new ArtifactLibraryStream(res);
    const onRequestAborted = () => controller.abort();
    req.once('aborted', onRequestAborted);
    res.once('close', onRequestAborted);
    if (req.aborted || res.destroyed) controller.abort();

    const send = async (event: string, data: Record<string, unknown>) => {
      if (stream.closed || controller.signal.aborted) return;
      await stream.send(event, { v: 1, ...data });
    };

    let completedWorkspaces = 0;
    const totalWorkspaces = targets.length;
    const reportProgress = async (
      stage: 'metadata' | 'content',
      activeWorkspace?: string,
      files?: { scannedFiles: number; totalFiles: number },
    ) => {
      await send('progress', {
        stage,
        completedWorkspaces,
        totalWorkspaces,
        ...(activeWorkspace !== undefined ? { activeWorkspace } : {}),
        ...(files ?? {}),
      });
    };

    try {
      await send('start', {
        totalWorkspaces,
        workspaces: targets.map((target) => ({
          workspaceCwd: target.runtime.workspaceCwd,
          ...(target.displayName !== undefined
            ? { displayName: target.displayName }
            : {}),
        })),
      });
      for (const resolution of resolutions) {
        if (resolution.kind !== 'error') continue;
        await send('workspace_done', {
          workspaceCwd: resolution.selector,
          error: { code: resolution.code, message: resolution.message },
        });
      }

      const readOptionsFor = (runtime: WorkspaceRuntime) => ({
        allowSidecarWrite: runtime.trusted,
        runtimeBaseDir: runtime.sessionRuntimeBaseDir,
        worktreeRoot: resolveRuntimeWorktreeRootSetting(runtime),
        signal: controller.signal,
        isSessionRetirementFenced: (id: string) =>
          isBridgeSessionRetirementFenced(runtime.bridge, id),
      });

      // Phase A: server-side metadata matching. The browser no longer pages
      // every workspace to find a title, branch, or bound PR number. Targets
      // start in priority order but overlap, so the current workspace's hits
      // are not held behind a slow neighbour's catalog.
      await runWithConcurrency(
        targets,
        METADATA_CONCURRENCY,
        async (target) => {
          const runtime = target.runtime;
          await reportProgress('metadata', runtime.workspaceCwd);
          try {
            let cursor: string | undefined;
            const seenCursors = new Set<string>();
            do {
              const page = await listWorkspaceSessionsForResponse(
                runtime.bridge,
                runtime.workspaceCwd,
                {
                  size: METADATA_PAGE_SIZE,
                  archiveState: 'active',
                  sortBy: 'recencyAt',
                  ...(cursor ? { cursor } : {}),
                },
                readOptionsFor(runtime),
              );
              if (controller.signal.aborted || stream.closed) return;
              for (const session of page.sessions) {
                if (!sessionMatchesMetadata(session, needle)) continue;
                await send('metadata_hits', {
                  workspaceCwd: runtime.workspaceCwd,
                  session,
                });
              }
              cursor = page.nextCursor;
              if (!cursor || seenCursors.has(cursor)) break;
              seenCursors.add(cursor);
            } while (!controller.signal.aborted && !stream.closed);
          } catch (error) {
            if (controller.signal.aborted || stream.closed) return;
            await send('workspace_done', {
              workspaceCwd: runtime.workspaceCwd,
              error: {
                code: 'session_search_failed',
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }
        },
        { signal: controller.signal, shouldStop: () => stream.closed },
      );

      // Phase B: transcript content search, bounded across workspaces and
      // bounded again inside each native helper.
      await runWithConcurrency(
        targets,
        WORKSPACE_CONCURRENCY,
        async (target) => {
          const runtime = target.runtime;
          let timedOut = false;
          try {
            await reportProgress('content', runtime.workspaceCwd);
            const result = await searchWorkspaceSessionsForResponse(
              runtime.workspaceCwd,
              parsed.q,
              {
                ...(parsed.maxResults !== undefined
                  ? { maxResults: parsed.maxResults }
                  : {}),
                threads: HELPER_THREADS,
                onProgress: (files) => {
                  void reportProgress(
                    'content',
                    runtime.workspaceCwd,
                    files,
                  ).catch(() => undefined);
                },
                onResult: (hit) => {
                  void send('content_hit', {
                    workspaceCwd: runtime.workspaceCwd,
                    session: hit.session,
                    snippet: hit.snippet,
                  }).catch(() => undefined);
                },
              },
              readOptionsFor(runtime),
            );
            timedOut = result.timedOut === true;
          } catch (error) {
            if (controller.signal.aborted || stream.closed) return;
            completedWorkspaces++;
            await send('workspace_done', {
              workspaceCwd: runtime.workspaceCwd,
              error: {
                code: 'session_search_failed',
                message: error instanceof Error ? error.message : String(error),
              },
            });
            await reportProgress('content');
            return;
          }
          if (controller.signal.aborted || stream.closed) return;
          completedWorkspaces++;
          await send('workspace_done', {
            workspaceCwd: runtime.workspaceCwd,
            ...(timedOut ? { timedOut: true } : {}),
          });
          await reportProgress('content');
        },
        { signal: controller.signal, shouldStop: () => stream.closed },
      );

      if (!controller.signal.aborted && !stream.closed) {
        await send('done', {});
      }
    } catch (error) {
      if (!controller.signal.aborted && !stream.closed) {
        deps.daemonLog?.warn('session search stream failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        await send('error', {
          status: 500,
          code: 'session_search_failed',
          message: 'Failed to search sessions',
        }).catch(() => undefined);
      }
    } finally {
      req.off('aborted', onRequestAborted);
      res.off('close', onRequestAborted);
      // Aborting is what kills the in-flight native helpers: the scanner's
      // signal listener tears the child down, so a closed browser tab cannot
      // leave multi-thread scans running against the disk.
      controller.abort();
      stream.end();
    }
  });
}
