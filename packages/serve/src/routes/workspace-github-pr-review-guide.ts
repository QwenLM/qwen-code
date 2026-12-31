/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { parseGitHubPullRequestTarget } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import { isValidGitHubFullHeadSha } from '@qwen-code/qwen-code-core/utils/github-pr-merge.js';
import {
  buildPrReviewGuidePrompt,
  normalizePrReviewGuide,
  type PrReviewGuide,
} from '@qwen-code/qwen-code-core/utils/github-pr-review-guide.js';
import {
  buildPrReviewGuideInputFromGitHub,
  fetchGitHubPullRequestFilesWithPatches,
  fetchWorkspaceGitHubPullRequestReviewGuideMeta,
  type WorkspaceGitHubPrReviewGuideMeta,
} from '@qwen-code/qwen-code-core/utils/github-pr-review-guide-fetch.js';
import {
  canonicalGhRepoArg,
  canonicalGhRepoHost,
  ghRepoArgHost,
  isSafeGhRepoArg,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  acpMethodNotFoundPayload,
  isAcpMethodNotFoundError,
} from '../server/acp-method-not-found.js';
import type { SendBridgeError } from '../server/error-response.js';
import { isAllowedPrSelectorHost } from '../server/pr-watch-gh-hosts.js';
import { safeBody } from '../server/request-helpers.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveSessionManagedGitCwdForRoute,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  createRequestAbortScope,
  mapActionFailureToHttp,
  parsePrNumberParam,
  sendActionError,
} from './session-pr-actions-route.js';
import { applyReadHeaders } from './workspace-file-read.js';
import {
  readCachedPrReviewGuide,
  writeCachedPrReviewGuide,
  type PrReviewGuideCacheKey,
} from './workspace-github-pr-review-guide-store.js';

const debugLogger = createDebugLogger('GITHUB_PR_REVIEW_GUIDE');

export const WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY =
  'workspace_github_pr_review_guide' as const;

const MAX_MODEL_OUTPUT_BYTES = 128 * 1024;
const ALLOWED_POST_KEYS = new Set(['force']);

export interface WorkspaceGitHubPrReviewGuideRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  sendBridgeError: SendBridgeError;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  fetchMeta?: typeof fetchWorkspaceGitHubPullRequestReviewGuideMeta;
  fetchFiles?: typeof fetchGitHubPullRequestFilesWithPatches;
  isAllowedHost?: typeof isAllowedPrSelectorHost;
  now?: () => number;
}

interface ParsedRepoQuery {
  canonicalRepo: string;
  host: string;
  repoSlug: string;
}

function parseRepoQuery(
  rawRepo: unknown,
): { ok: true; value: ParsedRepoQuery | undefined } | { ok: false } {
  if (rawRepo === undefined) return { ok: true, value: undefined };
  if (typeof rawRepo !== 'string' || !isSafeGhRepoArg(rawRepo)) {
    return { ok: false };
  }
  const canonicalRepo = canonicalGhRepoArg(rawRepo) ?? rawRepo;
  const rawHost = ghRepoArgHost(canonicalRepo);
  const host = canonicalGhRepoHost(rawHost ?? 'github.com');
  const segments = canonicalRepo.split('/');
  const repoSlug =
    segments.length === 3
      ? `${segments[1]}/${segments[2]}`
      : `${segments[0]}/${segments[1]}`;
  return { ok: true, value: { canonicalRepo, host, repoSlug } };
}

function parseHeadShaQuery(
  rawHeadSha: unknown,
): { ok: true; value: string | undefined } | { ok: false } {
  if (rawHeadSha === undefined) return { ok: true, value: undefined };
  if (typeof rawHeadSha !== 'string') return { ok: false };
  const trimmed = rawHeadSha.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!isValidGitHubFullHeadSha(trimmed)) return { ok: false };
  return { ok: true, value: trimmed.toLowerCase() };
}

function makeInFlightKey(key: PrReviewGuideCacheKey, headSha: string): string {
  return `${key.workspaceId}\u0000${key.host.toLowerCase()}\u0000${key.repo.toLowerCase()}\u0000${key.prNumber}\u0000${headSha}`;
}

function makeInFlightPrefix(key: PrReviewGuideCacheKey): string {
  return `${key.workspaceId}\u0000${key.host.toLowerCase()}\u0000${key.repo.toLowerCase()}\u0000${key.prNumber}\u0000`;
}

type GenerationOutcome =
  | { kind: 'ok'; guide: PrReviewGuide }
  | { kind: 'generation_closed'; error: unknown }
  | {
      kind: 'github_error';
      reason: Parameters<typeof mapActionFailureToHttp>[0];
      message: string;
      binary?: string;
    }
  | {
      kind: 'generation_error';
      status: 409 | 501 | 502 | 503;
      code: string;
      message: string;
      retryable: boolean;
    };

interface InFlightGenerationEntry {
  controller: AbortController;
  subscribers: number;
  promise: Promise<GenerationOutcome>;
}

function waitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => void,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    onAbort();
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    const handleAbort = () => {
      onAbort();
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        resolve({ aborted: false, value });
      },
      (err) => {
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      },
    );
  });
}

async function runModelGeneration(
  runtime: WorkspaceRuntime,
  prompt: string,
  signal: AbortSignal,
): Promise<{ text: string; model?: string }> {
  const generate = runtime.bridge.generateWorkspaceContent;
  if (!generate) {
    throw new Error('Workspace generation is not supported by this bridge.');
  }
  const stream = generate.call(runtime.bridge, prompt, signal, undefined);
  let text = '';
  let textBytes = 0;
  let model: string | undefined;

  for await (const event of stream) {
    if (signal.aborted) break;
    if (event.type === 'delta') {
      const chunkBytes = Buffer.byteLength(event.text, 'utf8');
      if (textBytes + chunkBytes > MAX_MODEL_OUTPUT_BYTES) {
        throw new Error(
          'Model output exceeded the maximum allowed review guide size.',
        );
      }
      text += event.text;
      textBytes += chunkBytes;
    } else if (event.type === 'done') {
      model = event.model;
    }
  }
  return { text, ...(model ? { model } : {}) };
}

export function registerWorkspaceGitHubPrReviewGuideRoutes(
  app: Application,
  deps: WorkspaceGitHubPrReviewGuideRouteDeps,
): void {
  const fetchMeta =
    deps.fetchMeta ?? fetchWorkspaceGitHubPullRequestReviewGuideMeta;
  const fetchFiles = deps.fetchFiles ?? fetchGitHubPullRequestFilesWithPatches;
  const isAllowedHost = deps.isAllowedHost ?? isAllowedPrSelectorHost;
  const now = deps.now ?? (() => Date.now());

  // Bounded in-memory table of active generations only; every entry is removed
  // in `finally` as soon as the single-flight promise settles.
  const inFlight = new Map<string, InFlightGenerationEntry>();

  const hasInFlightForPr = (
    key: PrReviewGuideCacheKey,
    headSha?: string,
  ): boolean => {
    if (headSha) {
      if (inFlight.has(makeInFlightKey(key, headSha))) return true;
    }
    const prefix = makeInFlightPrefix(key);
    for (const activeKey of inFlight.keys()) {
      if (activeKey.startsWith(prefix)) return true;
    }
    return false;
  };

  const resolveTrustedRuntime = (
    req: Request,
    res: Response,
    route: string,
  ): WorkspaceRuntime | null => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return null;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return null;
    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      if (!sendGenerationClosedError(res, err)) {
        deps.sendBridgeError(res, err, { route });
      }
      return null;
    }
    return runtime;
  };

  const checkAllowedHost = async (
    host: string,
    cwd: string,
    runtime: WorkspaceRuntime,
  ): Promise<boolean> => isAllowedHost(host, cwd, runtime.env.effectiveEnv);

  const assertOpenOrRespond = (
    runtime: WorkspaceRuntime,
    res: Response,
    route: string,
  ): boolean => {
    try {
      runtime.generationGuard?.assertOpen();
      return true;
    } catch (err) {
      if (!sendGenerationClosedError(res, err)) {
        deps.sendBridgeError(res, err, { route });
      }
      return false;
    }
  };

  app.get(
    '/workspaces/:workspace/github/prs/:number/review-guide',
    async (req, res) => {
      const route =
        'GET /workspaces/:workspace/github/prs/:number/review-guide';
      applyReadHeaders(res);
      const runtime = resolveTrustedRuntime(req, res, route);
      if (!runtime) return;

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      const parsedRepo = parseRepoQuery(req.query['repo']);
      if (!parsedRepo.ok) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'repo must be a valid [host/]owner/repo slug',
          status: 400,
        });
        return;
      }
      const parsedHeadSha = parseHeadShaQuery(req.query['headSha']);
      if (!parsedHeadSha.ok) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'headSha must be a 40-character hexadecimal git commit SHA',
          status: 400,
        });
        return;
      }

      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
        { materialize: false },
      );
      if (cwd === undefined) return;
      if (!assertOpenOrRespond(runtime, res, route)) return;

      if (parsedRepo.value !== undefined) {
        const allowed = await checkAllowedHost(
          parsedRepo.value.host,
          cwd,
          runtime,
        );
        if (!assertOpenOrRespond(runtime, res, route)) return;
        if (!allowed) {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'pull request host is not configured for this workspace',
            status: 400,
          });
          return;
        }
      }

      const abortScope = createRequestAbortScope(res);
      try {
        let cacheKey: PrReviewGuideCacheKey;
        let currentHeadSha: string | undefined;

        if (
          parsedRepo.value !== undefined &&
          parsedHeadSha.value !== undefined
        ) {
          // Fast path: validated repo + full headSha let us answer directly
          // from disk cache without spending a GitHub API call.
          cacheKey = {
            workspaceId: runtime.workspaceId,
            host: parsedRepo.value.host,
            repo: parsedRepo.value.repoSlug,
            prNumber,
          };
          currentHeadSha = parsedHeadSha.value;
        } else {
          const metaResult = await fetchMeta(cwd, prNumber, {
            ...(parsedRepo.value !== undefined
              ? { repo: parsedRepo.value.canonicalRepo }
              : {}),
            env: runtime.env.effectiveEnv,
            signal: abortScope.signal,
            isResolvedHostAllowed: (host) =>
              checkAllowedHost(host, cwd, runtime),
          });
          if (abortScope.signal.aborted || res.writableEnded) return;
          if (!assertOpenOrRespond(runtime, res, route)) return;
          if (metaResult.kind === 'error') {
            sendActionError(
              res,
              mapActionFailureToHttp(
                metaResult.reason,
                metaResult.message,
                runtime.workspaceCwd,
                { binary: metaResult.binary, isMutation: false },
              ),
            );
            return;
          }
          cacheKey = {
            workspaceId: runtime.workspaceId,
            host: metaResult.meta.host,
            repo: metaResult.meta.repoSlug,
            prNumber,
          };
          currentHeadSha = metaResult.meta.headSha.toLowerCase();
        }

        const cached = await readCachedPrReviewGuide(
          runtime.sessionRuntimeBaseDir,
          cacheKey,
          currentHeadSha,
        );
        if (abortScope.signal.aborted || res.writableEnded) return;
        if (!assertOpenOrRespond(runtime, res, route)) return;

        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          status: cached.status,
          stale: cached.stale,
          cached: cached.guide !== null,
          inFlight: hasInFlightForPr(cacheKey, currentHeadSha),
          ...(currentHeadSha ? { currentHeadSha } : {}),
          guide: cached.guide,
        });
      } catch (err) {
        if (!abortScope.signal.aborted && !res.writableEnded) {
          deps.sendBridgeError(res, err, { route });
        }
      } finally {
        abortScope.dispose();
      }
    },
  );

  app.post(
    '/workspaces/:workspace/github/prs/:number/review-guide',
    deps.mutate(),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/github/prs/:number/review-guide';
      const runtime = resolveTrustedRuntime(req, res, route);
      if (!runtime) return;

      if (!runtime.bridge.generateWorkspaceContent) {
        res.status(501).json({
          error:
            'PR review guide generation is not supported by this workspace bridge.',
          code: 'workspace_pr_review_guide_unavailable',
          status: 501,
        });
        return;
      }

      const prNumber = parsePrNumberParam(req, res);
      if (prNumber === null) return;

      const body = safeBody(req);
      for (const key of Object.keys(body)) {
        if (!ALLOWED_POST_KEYS.has(key)) {
          res.status(400).json({
            errorKind: 'parse_error',
            error: `Unknown field: ${key}`,
            status: 400,
          });
          return;
        }
      }
      if (body['force'] !== undefined && typeof body['force'] !== 'boolean') {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'force must be a boolean',
          status: 400,
        });
        return;
      }
      const force = body['force'] === true;

      const parsedRepo = parseRepoQuery(req.query['repo']);
      if (!parsedRepo.ok) {
        res.status(400).json({
          errorKind: 'parse_error',
          error: 'repo must be a valid [host/]owner/repo slug',
          status: 400,
        });
        return;
      }
      const cwd = await resolveSessionManagedGitCwdForRoute(
        req,
        res,
        runtime,
        route,
        deps.sendBridgeError,
        { materialize: false },
      );
      if (cwd === undefined) return;
      if (!assertOpenOrRespond(runtime, res, route)) return;

      if (parsedRepo.value !== undefined) {
        const allowed = await checkAllowedHost(
          parsedRepo.value.host,
          cwd,
          runtime,
        );
        if (!assertOpenOrRespond(runtime, res, route)) return;
        if (!allowed) {
          res.status(400).json({
            errorKind: 'parse_error',
            error: 'pull request host is not configured for this workspace',
            status: 400,
          });
          return;
        }
      }

      const abortScope = createRequestAbortScope(res);
      try {
        // Always fetch authoritative PR metadata before generating so headSha
        // and repo identity come from GitHub rather than client input.
        const metaResult = await fetchMeta(cwd, prNumber, {
          ...(parsedRepo.value !== undefined
            ? { repo: parsedRepo.value.canonicalRepo }
            : {}),
          env: runtime.env.effectiveEnv,
          signal: abortScope.signal,
          isResolvedHostAllowed: (host) => checkAllowedHost(host, cwd, runtime),
        });
        if (abortScope.signal.aborted || res.writableEnded) return;
        if (!assertOpenOrRespond(runtime, res, route)) return;
        if (metaResult.kind === 'error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              metaResult.reason,
              metaResult.message,
              runtime.workspaceCwd,
              { binary: metaResult.binary, isMutation: false },
            ),
          );
          return;
        }

        const meta: WorkspaceGitHubPrReviewGuideMeta = {
          ...metaResult.meta,
          headSha: metaResult.meta.headSha.toLowerCase(),
        };
        const cacheKey: PrReviewGuideCacheKey = {
          workspaceId: runtime.workspaceId,
          host: meta.host,
          repo: meta.repoSlug,
          prNumber,
        };
        const flightKey = makeInFlightKey(cacheKey, meta.headSha);

        // Return exact disk cache hit unless force regeneration was requested
        // or a generation for the same key is already running.
        if (!force && !inFlight.has(flightKey)) {
          const existing = await readCachedPrReviewGuide(
            runtime.sessionRuntimeBaseDir,
            cacheKey,
            meta.headSha,
          );
          if (abortScope.signal.aborted || res.writableEnded) return;
          if (!assertOpenOrRespond(runtime, res, route)) return;
          if (existing.status === 'ready') {
            res.status(200).json({
              v: 1,
              workspaceCwd: runtime.workspaceCwd,
              status: 'ready',
              stale: false,
              cached: true,
              inFlight: false,
              currentHeadSha: meta.headSha,
              guide: existing.guide,
            });
            return;
          }
        }

        let entry = inFlight.get(flightKey);
        if (!entry) {
          const controller = new AbortController();
          const createdEntry: InFlightGenerationEntry = {
            controller,
            subscribers: 0,
            promise: Promise.resolve({
              kind: 'generation_error',
              status: 503,
              code: 'review_guide_aborted',
              message: 'Review guide generation was cancelled.',
              retryable: true,
            }),
          };
          inFlight.set(flightKey, createdEntry);
          createdEntry.promise = (async (): Promise<GenerationOutcome> => {
            try {
              runtime.generationGuard?.assertOpen();
              const target = parseGitHubPullRequestTarget(meta.url);
              if (
                !target ||
                canonicalGhRepoHost(target.host) !== meta.host ||
                target.owner.toLowerCase() !== meta.owner.toLowerCase() ||
                target.repo.toLowerCase() !== meta.repo.toLowerCase() ||
                target.number !== meta.number
              ) {
                return {
                  kind: 'github_error',
                  reason: 'invalid_url',
                  message:
                    'Resolved pull request URL does not match PR metadata.',
                };
              }
              const filesResult = await fetchFiles(target, cwd, {
                changedFilesHint: meta.changedFiles,
                env: runtime.env.effectiveEnv,
                signal: controller.signal,
              });
              if (filesResult.kind === 'error') {
                return {
                  kind: 'github_error',
                  reason: filesResult.reason,
                  message: filesResult.message,
                  binary: filesResult.binary,
                };
              }
              if (controller.signal.aborted) {
                return {
                  kind: 'generation_error',
                  status: 503,
                  code: 'review_guide_aborted',
                  message: 'Review guide generation was cancelled.',
                  retryable: true,
                };
              }
              // A workspace may enter replacement/shutdown while files are
              // being fetched; fail before spending a model call.
              runtime.generationGuard?.assertOpen();

              const expectedHeadSha = meta.headSha.toLowerCase();
              const headMismatchOutcome = (): GenerationOutcome => ({
                kind: 'generation_error',
                status: 409,
                code: 'review_guide_head_mismatch',
                message:
                  'Pull request head commit changed while loading files. Please retry.',
                retryable: true,
              });
              if (
                filesResult.hasInconsistentHeadSha === true ||
                (filesResult.observedHeadSha !== undefined &&
                  filesResult.observedHeadSha.toLowerCase() !== expectedHeadSha)
              ) {
                return headMismatchOutcome();
              }
              if (
                filesResult.observedHeadSha === undefined ||
                filesResult.hasUnconfirmedHeadPages === true
              ) {
                // Blob-less pages (e.g. removed-only or mocked responses) cannot
                // prove which commit they came from; re-confirm the PR head once
                // before invoking the model so new-commit files never get
                // cached under an older headSha.
                const confirm = await fetchMeta(cwd, prNumber, {
                  repo:
                    meta.host === 'github.com'
                      ? meta.repoSlug
                      : `${meta.host}/${meta.repoSlug}`,
                  env: runtime.env.effectiveEnv,
                  signal: controller.signal,
                  isResolvedHostAllowed: (host) =>
                    checkAllowedHost(host, cwd, runtime),
                });
                if (controller.signal.aborted) {
                  return {
                    kind: 'generation_error',
                    status: 503,
                    code: 'review_guide_aborted',
                    message: 'Review guide generation was cancelled.',
                    retryable: true,
                  };
                }
                runtime.generationGuard?.assertOpen();
                if (confirm.kind === 'error') {
                  return {
                    kind: 'github_error',
                    reason: confirm.reason,
                    message: confirm.message,
                    binary: confirm.binary,
                  };
                }
                if (confirm.meta.headSha.toLowerCase() !== expectedHeadSha) {
                  return headMismatchOutcome();
                }
              }

              const guideInput = buildPrReviewGuideInputFromGitHub(
                meta,
                filesResult.files,
                filesResult.filesTruncated,
              );
              const prompt = buildPrReviewGuidePrompt(guideInput);

              const generated = await runModelGeneration(
                runtime,
                prompt,
                controller.signal,
              );
              if (controller.signal.aborted) {
                return {
                  kind: 'generation_error',
                  status: 503,
                  code: 'review_guide_aborted',
                  message: 'Review guide generation was cancelled.',
                  retryable: true,
                };
              }

              const guide = normalizePrReviewGuide(generated.text, guideInput, {
                generatedAt: new Date(now()).toISOString(),
                ...(generated.model ? { model: generated.model } : {}),
              });
              if (!guide) {
                return {
                  kind: 'generation_error',
                  status: 502,
                  code: 'review_guide_malformed',
                  message:
                    'Model returned an unreadable review guide response. Please retry.',
                  retryable: true,
                };
              }

              runtime.generationGuard?.assertOpen();
              await writeCachedPrReviewGuide(
                runtime.sessionRuntimeBaseDir,
                cacheKey,
                guide,
                {
                  assertCanCommit: () => runtime.generationGuard?.assertOpen(),
                  now,
                },
              );
              return { kind: 'ok', guide };
            } catch (err) {
              if (err instanceof WorkspaceGenerationClosedError) {
                return { kind: 'generation_closed', error: err };
              }
              if (isAcpMethodNotFoundError(err)) {
                return {
                  kind: 'generation_error',
                  status: 501,
                  code: 'not_implemented',
                  message: acpMethodNotFoundPayload(err).error,
                  retryable: false,
                };
              }
              debugLogger.debug('PR review guide generation failed', {
                workspaceId: runtime.workspaceId,
                prNumber,
                headSha: meta.headSha,
                error: err instanceof Error ? err.message : String(err),
              });
              return {
                kind: 'generation_error',
                status: 502,
                code: 'review_guide_generation_failed',
                message: 'Failed to generate PR review guide.',
                retryable: true,
              };
            } finally {
              if (inFlight.get(flightKey) === createdEntry) {
                inFlight.delete(flightKey);
              }
            }
          })();
          entry = createdEntry;
        }

        const currentEntry = entry;
        currentEntry.subscribers += 1;
        let released = false;
        const releaseSubscriber = (abortIfEmpty: boolean) => {
          if (released) return;
          released = true;
          currentEntry.subscribers = Math.max(0, currentEntry.subscribers - 1);
          if (
            abortIfEmpty &&
            currentEntry.subscribers === 0 &&
            inFlight.get(flightKey) === currentEntry
          ) {
            // Remove synchronously before aborting so a new request arriving
            // before the aborted promise's `finally` runs never subscribes to a
            // dead entry.
            inFlight.delete(flightKey);
            currentEntry.controller.abort();
          }
        };

        const outcome = await waitWithAbort(
          currentEntry.promise,
          abortScope.signal,
          () => releaseSubscriber(true),
        );
        releaseSubscriber(false);
        if (outcome.aborted || res.writableEnded) return;

        const result = outcome.value;
        if (result.kind === 'generation_closed') {
          if (!sendGenerationClosedError(res, result.error)) {
            deps.sendBridgeError(res, result.error, { route });
          }
          return;
        }
        if (result.kind === 'github_error') {
          sendActionError(
            res,
            mapActionFailureToHttp(
              result.reason,
              result.message,
              runtime.workspaceCwd,
              { binary: result.binary, isMutation: false },
            ),
          );
          return;
        }
        if (result.kind === 'generation_error') {
          res.status(result.status).json({
            error: result.message,
            code: result.code,
            status: result.status,
            retryable: result.retryable,
          });
          return;
        }

        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          status: 'ready',
          stale: false,
          cached: false,
          inFlight: false,
          currentHeadSha: meta.headSha,
          guide: result.guide,
        });
      } catch (err) {
        if (!abortScope.signal.aborted && !res.writableEnded) {
          if (!sendGenerationClosedError(res, err)) {
            deps.sendBridgeError(res, err, { route });
          }
        }
      } finally {
        abortScope.dispose();
      }
    },
  );
}
