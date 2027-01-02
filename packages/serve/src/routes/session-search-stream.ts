/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, Response } from 'express';
import { parseSessionSource } from '@qwen-code/acp-bridge';
import type {
  DaemonSessionSearchStreamRequest,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { parseCallerSuppliedSessionId } from '../support/config/session-id.js';
import { isWorkspaceSession } from '../support/runtime/live-session-source.js';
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
import {
  canSearchSessionReferences,
  type WorkspaceEntry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  captureWorkspaceEntryCurrency,
  isGenerationClosedError,
  MAX_SELECTOR_CHARS,
  resolveWorkspaceEntryBySelectorAsync,
} from '../workspace-route-runtime.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';

const QUERY_MAX_LENGTH = 200;
const MAX_RESULTS_LIMIT = 50;
const MAX_REQUESTED_WORKSPACES = 256;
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
  isCurrent: () => boolean;
  displayName?: string;
  referenceSearch?: {
    needle: string;
    sessionIds: Set<string>;
    hits: DaemonSessionSummary[];
  };
}

type TargetResolution =
  | { kind: 'ok'; target: SearchTarget }
  | { kind: 'error'; selector: string; code: string; message: string };

const WORKSPACE_UNAVAILABLE_ERROR = {
  code: 'workspace_unavailable',
  message: 'Workspace runtime is no longer active.',
} as const;

/**
 * Mirrors the Web Shell's `sessionMatchesGitQuery` plus title/id matching, so
 * the server-side metadata phase finds exactly what the browser used to find
 * by paging every workspace itself. `needle` is already lowercased.
 */
export function sessionMatchesMetadata(
  session: DaemonSessionSummary,
  needle: string,
  referencesOnly = false,
): boolean {
  const titleOrId =
    session.displayName?.toLowerCase().includes(needle) ||
    session.sessionId.toLowerCase().includes(needle);
  if (referencesOnly) {
    return (
      titleOrId &&
      !session.isArchived &&
      !!session.lastUserPromptAt &&
      isWorkspaceSession(session) &&
      parseCallerSuppliedSessionId(session.sessionId).kind === 'valid'
    );
  }
  if (titleOrId) return true;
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

function classifyEntry(
  registry: WorkspaceRegistry,
  entry: WorkspaceEntry | undefined,
  referencesOnly: boolean,
): TargetResolution {
  if (!entry || entry.internal) {
    return {
      kind: 'error',
      selector: entry?.workspaceCwd ?? '',
      code: 'workspace_not_found',
      message: 'Workspace is not registered.',
    };
  }
  const { generation, isCurrent } = captureWorkspaceEntryCurrency(
    registry,
    entry,
  );
  if (!generation || !isCurrent()) {
    return {
      kind: 'error',
      selector: entry.workspaceCwd,
      code: 'workspace_unavailable',
      message: `Workspace runtime is ${entry.state}.`,
    };
  }
  const runtime = generation.runtime;
  // Reject every untrusted workspace (primary and secondary alike); never fall
  // back to the primary runtime.
  if (!runtime.trusted) {
    return {
      kind: 'error',
      selector: entry.workspaceCwd,
      code: 'untrusted_workspace',
      message: 'Workspace is not trusted.',
    };
  }
  const eligible = () => !referencesOnly || canSearchSessionReferences(entry);
  if (!eligible()) {
    return {
      kind: 'error',
      selector: entry.workspaceCwd,
      ...WORKSPACE_UNAVAILABLE_ERROR,
    };
  }
  return {
    kind: 'ok',
    target: {
      runtime,
      isCurrent: () => isCurrent() && eligible(),
      ...(entry.displayName !== undefined
        ? { displayName: entry.displayName }
        : {}),
    },
  };
}

async function resolveTargets(
  registry: WorkspaceRegistry,
  requested: readonly string[] | undefined,
  referencesOnly: boolean,
  isClosed?: () => boolean,
): Promise<TargetResolution[]> {
  if (requested === undefined) {
    return registry
      .listAllEntries()
      .filter((entry) => !entry.internal && entry.state === 'active')
      .map((entry) => classifyEntry(registry, entry, referencesOnly));
  }
  const seenWorkspaceIds = new Set<string>();
  const seenErrorSelectors = new Set<string>();
  const resolutions: TargetResolution[] = [];
  for (const selector of requested) {
    // Shed or disconnected clients must not keep paying selector realpaths.
    if (isClosed?.()) break;
    const entry = await resolveWorkspaceEntryBySelectorAsync(
      registry,
      selector,
    );
    const resolved = classifyEntry(registry, entry, referencesOnly);
    if (resolved.kind === 'ok') {
      if (seenWorkspaceIds.has(resolved.target.runtime.workspaceId)) continue;
      seenWorkspaceIds.add(resolved.target.runtime.workspaceId);
      resolutions.push(resolved);
    } else {
      const dedupeKey = entry?.workspaceId ?? selector;
      if (seenErrorSelectors.has(dedupeKey)) continue;
      seenErrorSelectors.add(dedupeKey);
      resolutions.push({ ...resolved, selector });
    }
  }
  return resolutions;
}

type StreamRequestBody = Partial<
  Record<keyof DaemonSessionSearchStreamRequest, unknown>
>;

function parseBody(
  rawBody: unknown,
  res: Response,
): DaemonSessionSearchStreamRequest | undefined {
  const body: StreamRequestBody =
    typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)
      ? (rawBody as StreamRequestBody)
      : {};
  const { referencesOnly } = body;
  if (referencesOnly !== undefined && typeof referencesOnly !== 'boolean') {
    res.status(400).json({
      error: '`referencesOnly` must be a boolean',
      code: 'invalid_search_references_only',
    });
    return undefined;
  }
  const q = typeof body.q === 'string' ? body.q.trim() : undefined;
  if (
    q === undefined ||
    (!referencesOnly && !q) ||
    q.length > QUERY_MAX_LENGTH
  ) {
    res.status(400).json({
      error: `\`q\` must be a ${referencesOnly ? '' : 'non-empty '}string of at most ${QUERY_MAX_LENGTH} characters`,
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
      !body.workspaces.every(
        (entry) =>
          typeof entry === 'string' &&
          entry.length > 0 &&
          entry.length <= MAX_SELECTOR_CHARS,
      )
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
  let sourceType: string | undefined;
  if (body.sourceType !== undefined) {
    const parsedSource = parseSessionSource(body.sourceType, undefined);
    if ('error' in parsedSource) {
      res.status(400).json({
        error: parsedSource.error,
        code: 'invalid_session_source',
      });
      return undefined;
    }
    sourceType = parsedSource.sourceType;
  }
  return {
    q,
    referencesOnly,
    ...(workspaces ? { workspaces } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
    ...(sourceType !== undefined ? { sourceType } : {}),
  };
}

/**
 * Cross-workspace session search over one SSE connection.
 *
 * Ownership: process-global route (no `:workspace` param), but every workspace
 * it touches is resolved to its own registered runtime via the shared selector
 * resolver, currency-checked against generation replacement or removal, and
 * executed under its own runtime storage. Unknown, untrusted (primary and
 * secondary alike), draining, transitioning, blocked, and removed workspaces
 * are reported per workspace and never served from the primary runtime.
 */
export function registerSessionSearchStreamRoutes(
  app: Application,
  deps: RegisterSessionSearchStreamRoutesDeps,
): void {
  const { workspaceRegistry } = deps;

  app.post('/sessions/search/stream', async (req: Request, res: Response) => {
    const parsed = parseBody(req.body, res);
    if (!parsed) return;
    const needle = parsed.q.toLowerCase();
    const referencesOnly = parsed.referencesOnly === true;
    // Admission precedes selector resolution: a shed or immediately closed
    // client must not pay up to MAX_REQUESTED_WORKSPACES realpath syscalls.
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
    const resolutions = await resolveTargets(
      workspaceRegistry,
      parsed.workspaces,
      referencesOnly,
      () => req.aborted || res.destroyed,
    );
    if (req.aborted || res.destroyed) return;
    const targets: SearchTarget[] = resolutions.flatMap((resolution) =>
      resolution.kind === 'ok' ? [resolution.target] : [],
    );
    const receiver =
      parsed.workspaces && resolutions[0]?.kind === 'ok'
        ? resolutions[0].target
        : undefined;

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

      const phaseAErrors = new Map<string, { code: string; message: string }>();
      const unavailableTargets = new Set<string>();

      // Phase A: server-side metadata matching. The browser no longer pages
      // every workspace to find a title, branch, or bound PR number. Targets
      // start in priority order but overlap, so the current workspace's hits
      // are not held behind a slow neighbour's catalog. Errors are recorded
      // here and emitted once in Phase B's single terminal `workspace_done`
      // frame per target.
      await runWithConcurrency(
        targets,
        METADATA_CONCURRENCY,
        async (target) => {
          const { runtime, isCurrent } = target;
          // Same maximum as content hits (the scanner's default is 20), so a
          // broad query cannot flood the dialog with unbounded metadata rows.
          const maxMetadataHits = parsed.maxResults ?? 20;
          let metadataHits = 0;
          const cwd = runtime.workspaceCwd;
          if (!isCurrent()) {
            unavailableTargets.add(cwd);
            return;
          }
          await reportProgress('metadata', cwd);
          if (referencesOnly) {
            target.referenceSearch = {
              needle,
              sessionIds: new Set(),
              hits: [],
            };
          }
          try {
            let cursor: string | undefined;
            const seenCursors = new Set<string>();
            do {
              if (referencesOnly && !isCurrent()) return;
              const page = await runWithWorkspaceRuntimeStorage(runtime, () =>
                listWorkspaceSessionsForResponse(
                  runtime.bridge,
                  cwd,
                  {
                    size: METADATA_PAGE_SIZE,
                    archiveState: 'active',
                    sortBy: 'recencyAt',
                    ...(parsed.sourceType !== undefined
                      ? { sourceType: parsed.sourceType }
                      : {}),
                    ...(cursor ? { cursor } : {}),
                  },
                  {
                    ...readOptionsFor(runtime),
                    referenceSearch: target.referenceSearch,
                  },
                ),
              );
              if (controller.signal.aborted || stream.closed) return;
              if (!isCurrent()) {
                unavailableTargets.add(cwd);
                return;
              }
              if (
                (page.liveMergeFailed || page.truncated) &&
                !phaseAErrors.has(cwd)
              ) {
                phaseAErrors.set(cwd, {
                  code: 'session_search_incomplete',
                  message: page.liveMergeFailed
                    ? 'Live sessions could not be merged into metadata search'
                    : 'Metadata search catalog was truncated',
                });
              }
              for (const session of page.sessions) {
                if (metadataHits >= maxMetadataHits) break;
                if (!sessionMatchesMetadata(session, needle, referencesOnly)) {
                  continue;
                }
                if (target.referenceSearch) {
                  if (
                    isBridgeSessionRetirementFenced(
                      runtime.bridge,
                      session.sessionId,
                    )
                  )
                    continue;
                  target.referenceSearch.hits.push(session);
                } else {
                  await send('metadata_hits', { workspaceCwd: cwd, session });
                }
                metadataHits++;
              }
              cursor = page.nextCursor;
              if (
                !cursor ||
                metadataHits >= maxMetadataHits ||
                seenCursors.has(cursor)
              )
                break;
              seenCursors.add(cursor);
            } while (!controller.signal.aborted && !stream.closed);
          } catch (error) {
            if (controller.signal.aborted || stream.closed) return;
            if (isGenerationClosedError(error) || !isCurrent()) {
              unavailableTargets.add(cwd);
              return;
            }
            phaseAErrors.set(cwd, {
              code: 'session_search_failed',
              message: error instanceof Error ? error.message : String(error),
            });
          }
        },
        { signal: controller.signal, shouldStop: () => stream.closed },
      );

      // Phase B: release reference hits after resolving ownership, or run
      // bounded transcript search. Emit one workspace_done per target.
      await runWithConcurrency(
        targets,
        WORKSPACE_CONCURRENCY,
        async (target) => {
          const { runtime, isCurrent } = target;
          const cwd = runtime.workspaceCwd;
          const finishTarget = async (payload: Record<string, unknown>) => {
            if (controller.signal.aborted || stream.closed) return;
            await send('workspace_done', { workspaceCwd: cwd, ...payload });
            completedWorkspaces++;
            await reportProgress(referencesOnly ? 'metadata' : 'content');
          };

          if (unavailableTargets.has(cwd) || !isCurrent()) {
            await finishTarget({ error: WORKSPACE_UNAVAILABLE_ERROR });
            return;
          }

          const metadataError = phaseAErrors.get(cwd);
          if (referencesOnly) {
            // A tag carries just the UUID. Another owner may have a different
            // title or be outside the result limit, so check the full catalog.
            for (const { sessionId, displayName, lastUserPromptAt } of target
              .referenceSearch?.hits ?? []) {
              if (controller.signal.aborted || stream.closed) return;
              if (!isCurrent() || (receiver && !receiver.isCurrent())) {
                await finishTarget({ error: WORKSPACE_UNAVAILABLE_ERROR });
                return;
              }
              if (isBridgeSessionRetirementFenced(runtime.bridge, sessionId))
                continue;
              const id = sessionId.toLowerCase();
              if (
                target !== receiver &&
                ((receiver &&
                  phaseAErrors.has(receiver.runtime.workspaceCwd)) ||
                  targets.some(
                    (other) =>
                      other !== target &&
                      other.referenceSearch?.sessionIds.has(id),
                  ))
              )
                continue;
              await send('metadata_hits', {
                workspaceCwd: cwd,
                session: {
                  sessionId,
                  workspaceCwd: cwd,
                  displayName,
                  lastUserPromptAt,
                },
              });
            }
            await finishTarget({ error: metadataError });
            return;
          }

          let timedOut = false;
          let truncated = false;
          try {
            await reportProgress('content', cwd);
            const result = await runWithWorkspaceRuntimeStorage(runtime, () =>
              searchWorkspaceSessionsForResponse(
                cwd,
                parsed.q,
                {
                  ...(parsed.maxResults !== undefined
                    ? { maxResults: parsed.maxResults }
                    : {}),
                  threads: HELPER_THREADS,
                  onProgress: (files) => {
                    if (!isCurrent()) return;
                    void reportProgress('content', cwd, files).catch(
                      () => undefined,
                    );
                  },
                  onHit: async (hit) => {
                    if (controller.signal.aborted || stream.closed) return;
                    if (!isCurrent()) {
                      // Do not abort here: finishTarget must still be able to
                      // emit workspace_unavailable after the scan resolves.
                      unavailableTargets.add(cwd);
                      return;
                    }
                    await send('content_hit', {
                      workspaceCwd: cwd,
                      session: hit.session,
                      snippet: hit.snippet,
                      ...(hit.matchField ? { matchField: hit.matchField } : {}),
                    });
                  },
                },
                readOptionsFor(runtime),
              ),
            );
            // Currency first: a generation that changed mid-scan must still
            // emit workspace_unavailable even when onHit aborted the scan.
            if (!isCurrent()) {
              await finishTarget({ error: WORKSPACE_UNAVAILABLE_ERROR });
              return;
            }
            if (controller.signal.aborted || stream.closed) return;
            timedOut = result.timedOut === true;
            truncated = result.truncated === true;
          } catch (error) {
            if (!isCurrent()) {
              await finishTarget({ error: WORKSPACE_UNAVAILABLE_ERROR });
              return;
            }
            if (controller.signal.aborted || stream.closed) return;
            const errPayload =
              isGenerationClosedError(error) || !isCurrent()
                ? WORKSPACE_UNAVAILABLE_ERROR
                : {
                    code: 'session_search_failed',
                    message:
                      error instanceof Error ? error.message : String(error),
                  };
            await finishTarget({ error: errPayload });
            return;
          }
          await finishTarget({
            ...(timedOut ? { timedOut: true } : {}),
            ...(truncated ? { truncated: true } : {}),
            ...(metadataError ? { error: metadataError } : {}),
          });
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
