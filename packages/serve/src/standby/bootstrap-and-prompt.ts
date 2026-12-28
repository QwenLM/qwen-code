/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import type { Application, NextFunction, Request, Response } from 'express';
import {
  MAX_WORKSPACE_PATH_LENGTH,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import {
  RequestedSessionIdRejectedError,
  RestoreInProgressError,
} from '../acp-session-bridge.js';
import { requestWasAuthenticated } from '../auth.js';
import type { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { getServeSandboxSessionRequestError } from '../execution-sandbox/guards.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { withPrimedTranscriptTailUuid } from '../prompt-terminal-ledger.js';
import { getRequestOAuthSession } from '../remote-oauth/csrf.js';
import { captureRuntimeGenerationAssertion } from '../routes/runtime-generation-assertion.js';
import {
  MEDIA_CONTENT_MAX_BLOCKS,
  mediaBlockParseError,
  parseMediaContentBlock,
} from '../routes/session-media-blocks.js';
import {
  admitSessionPrompt,
  type SessionPromptAdmission,
} from '../routes/session-prompt-admission.js';
import * as cwdInit from '../routes/session/initial-working-dir.js';
import { isClientDisconnected } from '../server/client-disconnect.js';
import type { SendBridgeError } from '../server/error-response.js';
import { getHeadCommit } from '../server/git-branch-ops.js';
import {
  isLocalDesktopRequest,
  parseClientIdHeader,
  safeBody,
} from '../server/request-helpers.js';
import {
  deleteDaemonSessionIfOrphan,
  type SessionArchiveCoordinator,
} from '../server/session-archive.js';
import {
  RequestedSessionIdAdmissionError,
  type RequestedSessionIdAdmission,
  type RequestedSessionIdReservation,
} from '../session-id-admission.js';
import { normalizeSessionIdForLookup } from '../support/config/session-id.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParamAsync,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  BootstrapAttemptStore,
  type BootstrapAndPromptReceipt,
  type BootstrapAttemptClaim,
  type FusedAttemptOutcome,
} from './bootstrap-attempt-store.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LLM_DISPATCH_WAIT_MS = 2_000;
const DEFAULT_FUSED_TURN_LOOKUP_WAIT_MS = 3_000;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class PreEnqueueCursorNonZeroError extends Error {
  constructor(readonly lastEventId: number) {
    super(
      `Expected pre-enqueue session event cursor 0, observed ${lastEventId}`,
    );
    this.name = 'PreEnqueueCursorNonZeroError';
  }
}

function isPreSpawnConflictError(err: unknown): boolean {
  return (
    err instanceof RequestedSessionIdRejectedError ||
    err instanceof RestoreInProgressError
  );
}

export type FusedAttemptTurnLookupHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => void;

export interface BootstrapAndPromptHandle {
  readonly handleFusedAttemptTurnLookup: FusedAttemptTurnLookupHandler;
  sealAndWait(): Promise<void>;
}

export interface RegisterBootstrapAndPromptRoutesDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
  promptDeadlineMs?: number;
  channelDeliveryAuthorizations?: ChannelDeliveryAuthorizationStore;
  executionSandbox?: ExecutionSandboxSettings;
  onFirstTurnSettled?: () => void;
  isClosing?: () => boolean;
  fusedAttemptTurnLookupWaitMs?: number;
}

interface ParsedBootstrapBody {
  readonly sessionId: string;
  readonly promptAttemptId: string;
  readonly workingDir: string;
  readonly model: string;
  readonly mode: ApprovalMode;
  readonly promptBlocks: Array<Record<string, unknown>>;
}

function parseNormalizedAbsolutePath(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.includes('\0') ||
    raw.length > MAX_WORKSPACE_PATH_LENGTH
  ) {
    return null;
  }
  const translated = translateAndCheckAbsoluteWorkspacePath(raw);
  if (translated === null) return null;
  const sep = process.platform === 'win32' ? /[/\\]/ : /\//;
  const segments = translated.split(sep);
  if (segments.includes('..') || segments.includes('.')) {
    return null;
  }
  const normalized = path.normalize(translated);
  const comparable =
    process.platform === 'win32' ? translated.replace(/\//g, '\\') : translated;
  if (normalized !== comparable) return null;
  return normalized;
}

function parseBootstrapAndPromptBody(
  body: Record<string, unknown>,
  workspaceCwd: string,
  res: Response,
): ParsedBootstrapBody | null {
  const rawSessionId = body['sessionId'];
  if (typeof rawSessionId !== 'string' || !UUID_RE.test(rawSessionId)) {
    res.status(400).json({
      code: 'invalid_session_id',
      error: '`sessionId` must be a valid RFC UUID',
    });
    return null;
  }
  const rawPromptAttemptId = body['promptAttemptId'];
  if (
    typeof rawPromptAttemptId !== 'string' ||
    !UUID_RE.test(rawPromptAttemptId)
  ) {
    res.status(400).json({
      code: 'invalid_prompt_attempt_id',
      error: '`promptAttemptId` must be a valid RFC UUID',
    });
    return null;
  }
  const workingDir = parseNormalizedAbsolutePath(body['workingDir']);
  if (workingDir === null) {
    res.status(400).json({
      code: 'invalid_working_dir',
      error: '`workingDir` must be a non-empty normalized absolute path',
    });
    return null;
  }
  if (!isWithinRoot(workingDir, workspaceCwd)) {
    res.status(403).json({
      code: 'containment_violation',
      error: `Directory is outside workspace root: ${workingDir}`,
      path: workingDir,
    });
    return null;
  }
  const model = body['model'];
  if (typeof model !== 'string' || model.trim().length === 0) {
    res.status(400).json({
      code: 'invalid_model',
      error: '`model` must be a non-blank string',
    });
    return null;
  }
  const mode = body['mode'];
  if (
    typeof mode !== 'string' ||
    mode.trim().length === 0 ||
    !APPROVAL_MODES.includes(mode as ApprovalMode)
  ) {
    res.status(400).json({
      code: 'invalid_mode',
      error: '`mode` must be a known approval mode',
      allowed: APPROVAL_MODES,
    });
    return null;
  }
  // Intentional PR-4/PR-5 request-schema contract freeze; consumed by PR-5.
  const deferMcpDiscovery = body['deferMcpDiscovery'];
  if (typeof deferMcpDiscovery !== 'boolean') {
    res.status(400).json({
      code: 'invalid_defer_mcp_discovery',
      error: '`deferMcpDiscovery` must be a boolean',
    });
    return null;
  }

  const rawPrompt = body['prompt'];
  if (
    typeof rawPrompt !== 'object' ||
    rawPrompt === null ||
    Array.isArray(rawPrompt)
  ) {
    res.status(400).json({
      code: 'invalid_prompt',
      error: '`prompt` must be an object with `text` and `attachments`',
    });
    return null;
  }
  const promptObj = rawPrompt as Record<string, unknown>;
  const text = promptObj['text'];
  const attachments = promptObj['attachments'];
  if (typeof text !== 'string' || !Array.isArray(attachments)) {
    res.status(400).json({
      code: 'invalid_prompt',
      error:
        '`prompt.text` must be a string and `prompt.attachments` must be an array',
    });
    return null;
  }
  if (attachments.length > MEDIA_CONTENT_MAX_BLOCKS) {
    res.status(400).json({
      code: 'invalid_prompt',
      error: `\`prompt.attachments\` must carry at most ${MEDIA_CONTENT_MAX_BLOCKS} items`,
    });
    return null;
  }
  const sanitizedAttachments: Array<Record<string, unknown>> = [];
  for (const item of attachments) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      res.status(400).json({
        code: 'invalid_prompt',
        error: 'each `prompt.attachments` element must be an object',
      });
      return null;
    }
    const record = item as Record<string, unknown>;
    if (record['type'] === 'image') {
      const parsed = parseMediaContentBlock(record);
      if (!parsed.valid) {
        res.status(400).json({
          code: 'invalid_prompt',
          error: mediaBlockParseError(parsed.code, '`prompt` image attachment'),
        });
        return null;
      }
      sanitizedAttachments.push({ ...parsed.block });
      continue;
    }
    const clean = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(record)) {
      if (!PROTO_KEYS.has(k)) clean[k] = v;
    }
    sanitizedAttachments.push(clean);
  }

  const promptBlocks: Array<Record<string, unknown>> = [];
  if (text.length > 0 || sanitizedAttachments.length === 0) {
    promptBlocks.push({ type: 'text', text });
  }
  for (const attachment of sanitizedAttachments) {
    promptBlocks.push(attachment);
  }

  return {
    sessionId: rawSessionId.toLowerCase(),
    promptAttemptId: rawPromptAttemptId,
    workingDir,
    model,
    mode: mode as ApprovalMode,
    promptBlocks,
  };
}

function verifyWorkspaceActiveAndTrusted(
  workspaceRegistry: WorkspaceRegistry,
  workspaceCwd: string,
  res: Response,
): boolean {
  const entry = workspaceRegistry.getEntryByWorkspaceCwd(workspaceCwd);
  if (!entry || entry.state !== 'active' || !entry.current?.runtime) {
    sendWorkspaceRuntimeUnavailable(res, entry);
    return false;
  }
  try {
    entry.current.guard.assertOpen();
  } catch {
    sendWorkspaceRuntimeUnavailable(res, entry);
    return false;
  }
  return requireTrustedWorkspaceRuntime(entry.current.runtime, res);
}

async function waitForInFlightOutcome(
  promise: Promise<FusedAttemptOutcome>,
  waitMs: number,
  req: Request,
  res: Response,
): Promise<
  | { readonly state: 'settled'; readonly outcome: FusedAttemptOutcome }
  | { readonly state: 'timeout' }
  | { readonly state: 'disconnected' }
> {
  if (req.aborted || isClientDisconnected(res)) {
    return { state: 'disconnected' };
  }
  return new Promise((resolve) => {
    let finished = false;
    const done = (
      result:
        | { readonly state: 'settled'; readonly outcome: FusedAttemptOutcome }
        | { readonly state: 'timeout' }
        | { readonly state: 'disconnected' },
    ) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      resolve(result);
    };
    const onDisconnect = () => {
      if (!res.writableEnded) done({ state: 'disconnected' });
    };
    const timer = setTimeout(() => done({ state: 'timeout' }), waitMs);
    timer.unref?.();
    req.once('aborted', onDisconnect);
    res.once('close', onDisconnect);
    void promise.then(
      (outcome) => done({ state: 'settled', outcome }),
      () => done({ state: 'settled', outcome: { kind: 'rolled_back' } }),
    );
  });
}

/**
 * Selected-runtime fused route: `POST /workspaces/:workspace/bootstrap-and-prompt`
 * plus bounded fused-attempt recovery hook for `GET /session/:id/turns/:promptId`.
 *
 * Mounted ONLY when `--standby-only` is active. Always returns JSON `202 Accepted`
 * on admission (never upgrades to SSE) and never falls back to the primary runtime.
 */
export function registerBootstrapAndPromptRoutes(
  app: Application,
  deps: RegisterBootstrapAndPromptRoutesDeps,
): BootstrapAndPromptHandle {
  const attemptStore = new BootstrapAttemptStore();
  const inFlightHandlers = new Set<Promise<void>>();
  let sealed = false;
  const isClosing = (): boolean => sealed || deps.isClosing?.() === true;
  const turnLookupWaitMs =
    deps.fusedAttemptTurnLookupWaitMs ?? DEFAULT_FUSED_TURN_LOOKUP_WAIT_MS;

  const lookupFusedAttempt = async (
    req: Request,
    res: Response,
  ): Promise<boolean> => {
    const rawId = req.params['id'];
    const rawPromptId = req.params['promptId'];
    if (
      typeof rawId !== 'string' ||
      rawId.length === 0 ||
      typeof rawPromptId !== 'string' ||
      rawPromptId.length === 0
    ) {
      return false;
    }
    const sessionId = normalizeSessionIdForLookup(rawId);
    const match = attemptStore.lookup(sessionId, rawPromptId);
    if (match.kind === 'none') return false;

    if (!requestWasAuthenticated(req) || getRequestOAuthSession(req)) {
      res.status(401).json({
        code: 'UNAUTHORIZED',
        error: 'Verified bearer authentication is required.',
      });
      return true;
    }
    if (listenerIdentityOf(req).kind !== 'primary') {
      res.status(403).json({
        code: 'FORBIDDEN',
        error:
          'Bootstrap-and-prompt recovery is only available on the primary listener.',
      });
      return true;
    }

    if (isClosing()) {
      res.status(503).json({
        code: 'daemon_shutting_down',
        error: 'Daemon is shutting down.',
      });
      return true;
    }
    if (parseClientIdHeader(req, res) === null) return true;

    if (match.kind === 'admitted') {
      if (
        !verifyWorkspaceActiveAndTrusted(
          deps.workspaceRegistry,
          match.workspaceCwd,
          res,
        )
      ) {
        return true;
      }
      res.status(200).json(match.receipt);
      return true;
    }

    if (
      !verifyWorkspaceActiveAndTrusted(
        deps.workspaceRegistry,
        match.workspaceCwd,
        res,
      )
    ) {
      return true;
    }

    const waited = await waitForInFlightOutcome(
      match.promise,
      turnLookupWaitMs,
      req,
      res,
    );
    if (waited.state === 'disconnected') return true;
    if (isClosing()) {
      res.status(503).json({
        code: 'daemon_shutting_down',
        error: 'Daemon is shutting down.',
      });
      return true;
    }
    if (waited.state === 'settled') {
      if (waited.outcome.kind === 'rolled_back') return false;
      if (
        !verifyWorkspaceActiveAndTrusted(
          deps.workspaceRegistry,
          match.workspaceCwd,
          res,
        )
      ) {
        return true;
      }
      res.status(200).json(waited.outcome.receipt);
      return true;
    }

    if (
      !verifyWorkspaceActiveAndTrusted(
        deps.workspaceRegistry,
        match.workspaceCwd,
        res,
      )
    ) {
      return true;
    }
    res.status(409).json({
      code: 'ATTEMPT_IN_FLIGHT',
      error: 'Bootstrap-and-prompt attempt is still in flight.',
    });
    return true;
  };

  const handleFusedAttemptTurnLookup: FusedAttemptTurnLookupHandler = (
    req,
    res,
    next,
  ) => {
    void lookupFusedAttempt(req, res).then(
      (handled) => {
        if (!handled) next();
      },
      (err) => next(err),
    );
  };

  app.post(
    '/workspaces/:workspace/bootstrap-and-prompt',
    async (req: Request, res: Response) => {
      const t3ContainerInMs = Date.now();
      const work = (async () => {
        if (!requestWasAuthenticated(req) || getRequestOAuthSession(req)) {
          res.status(401).json({
            code: 'UNAUTHORIZED',
            error: 'Verified bearer authentication is required.',
          });
          return;
        }
        if (listenerIdentityOf(req).kind !== 'primary') {
          res.status(403).json({
            code: 'FORBIDDEN',
            error:
              'Bootstrap-and-prompt is only available on the primary listener.',
          });
          return;
        }
        if (isClosing()) {
          res.status(503).json({
            code: 'daemon_shutting_down',
            error: 'Daemon is shutting down.',
          });
          return;
        }

        const rawWorkspace = req.params['workspace'];
        const workspaceCwd = parseNormalizedAbsolutePath(rawWorkspace);
        if (workspaceCwd === null) {
          res.status(400).json({
            code: 'INVALID_WORKSPACE',
            error: '`:workspace` must be a non-empty normalized absolute path.',
          });
          return;
        }

        const body = safeBody(req);
        if (deps.executionSandbox) {
          const sandboxError = getServeSandboxSessionRequestError(body);
          if (sandboxError) {
            res.status(400).json({
              error: sandboxError,
              code: 'unsupported_operation',
            });
            return;
          }
        }

        const parsed = parseBootstrapAndPromptBody(body, workspaceCwd, res);
        if (parsed === null) return;

        const requestedClientId = parseClientIdHeader(req, res);
        if (requestedClientId === null) return;

        let resolvedRuntime: WorkspaceRuntime | undefined;
        let claim: BootstrapAttemptClaim | undefined;
        let reservation: RequestedSessionIdReservation | undefined;
        let spawnAttempted = false;
        let spawnCompleted = false;
        let promptAdmitted = false;
        let preAdmissionAborted = false;

        const deleteCreatedSession = (sessionId: string) => {
          const targetRuntime = resolvedRuntime;
          if (!targetRuntime) return Promise.resolve();
          return runWithWorkspaceRuntimeStorage(targetRuntime, () =>
            deleteDaemonSessionIfOrphan({
              sessionId,
              service: createWorkspaceRuntimeSessionService(targetRuntime),
              bridge: targetRuntime.bridge,
              coordinator: deps.archiveCoordinator,
              runtimeWorkspaceCwd: targetRuntime.workspaceCwd,
            }),
          );
        };

        const cleanupSpawnedSession = async (session: {
          sessionId: string;
          attached: boolean;
          clientId?: string;
        }): Promise<void> => {
          const targetRuntime = resolvedRuntime;
          if (!targetRuntime) return;
          if (!session.attached) {
            await deleteCreatedSession(session.sessionId).catch(() => {});
          } else {
            await targetRuntime.bridge
              .detachClient(session.sessionId, session.clientId)
              .catch(() => {});
          }
          spawnCompleted = false;
        };

        const onPreDisconnect = () => {
          if (!res.writableEnded) {
            preAdmissionAborted = true;
          }
        };
        const detachPreDisconnect = () => {
          req.off('aborted', onPreDisconnect);
          res.off('close', onPreDisconnect);
        };
        // Keep the pre-admission disconnect guard active across workspace/id
        // reservation, spawn, and cwd relocation right up to
        // admitSessionPrompt() so a disconnect before admission never launches
        // a billable LLM turn or leaks an orphan session.
        req.once('aborted', onPreDisconnect);
        res.once('close', onPreDisconnect);

        try {
          const runtime = await resolveWorkspaceRuntimeFromParamAsync(
            deps.workspaceRegistry,
            { params: { workspace: workspaceCwd } } as unknown as Request,
            res,
            'workspace',
          );
          if (!runtime) return;
          resolvedRuntime = runtime;
          if (preAdmissionAborted || isClientDisconnected(res)) {
            return;
          }
          if (isClosing()) {
            res.status(503).json({
              code: 'daemon_shutting_down',
              error: 'Daemon is shutting down.',
            });
            return;
          }
          if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
          if (runtime.provenance === 'live-conversation') {
            res.status(400).json({
              error:
                'Sessions in the Conversations workspace can only be created by Live Voice.',
              code: 'live_session_creation_reserved',
            });
            return;
          }
          const assertRuntimeGenerationOpen = captureRuntimeGenerationAssertion(
            deps.workspaceRegistry,
            runtime,
          );
          const wd = cwdInit.parseInitialWorkingDir(
            { workingDir: parsed.workingDir },
            runtime.workspaceCwd,
            runtime,
            res,
          );
          if (!wd) return;

          const claimResult = attemptStore.claim(
            parsed.sessionId,
            parsed.promptAttemptId,
            runtime.workspaceCwd,
          );
          if (!claimResult.ok) {
            res.status(409).json({
              code: claimResult.code,
              error:
                claimResult.code === 'ATTEMPT_IN_FLIGHT'
                  ? 'A bootstrap-and-prompt attempt is already in flight.'
                  : 'Session already exists.',
            });
            return;
          }
          claim = claimResult.claim;

          try {
            reservation = await deps.requestedSessionIdAdmission.reserveCreate(
              parsed.sessionId,
              {
                bridge: runtime.bridge,
                workspaceCwd: runtime.workspaceCwd,
                workspaceId: runtime.workspaceId,
              },
            );
          } catch (error) {
            if (error instanceof RequestedSessionIdAdmissionError) {
              const status =
                error.code === 'session_id_admission_unavailable' ? 503 : 409;
              res.status(status).json({
                code:
                  status === 503
                    ? 'session_id_admission_unavailable'
                    : 'SESSION_ALREADY_EXISTS',
                error: error.message,
                sessionId: parsed.sessionId,
              });
              return;
            }
            throw error;
          }

          if (isClosing()) {
            res.status(503).json({
              code: 'daemon_shutting_down',
              error: 'Daemon is shutting down.',
            });
            return;
          }
          assertRuntimeGenerationOpen?.();

          const plainBaseCommit = await cwdInit.resolvePlainBaseCommit(
            runtime.workspaceCwd,
            getHeadCommit,
          );
          if (preAdmissionAborted || isClientDisconnected(res)) {
            return;
          }
          assertRuntimeGenerationOpen?.();

          let session;
          try {
            spawnAttempted = true;
            session = await runtime.bridge.spawnOrAttach({
              workspaceCwd: runtime.workspaceCwd,
              sessionId: parsed.sessionId,
              sessionScope: 'thread',
              sourceType: 'default',
              modelServiceId: parsed.model,
              approvalMode: parsed.mode,
              suppressStartupEvents: true,
              ...(requestedClientId !== undefined
                ? { clientId: requestedClientId }
                : {}),
              ...cwdInit.buildSpawnFields(wd, plainBaseCommit),
            });
          } catch (spawnErr) {
            if (preAdmissionAborted || isClientDisconnected(res)) {
              if (!isPreSpawnConflictError(spawnErr)) {
                await deleteCreatedSession(parsed.sessionId).catch(() => {});
              }
              return;
            }
            if (
              cwdInit.handleSpawnInitialCwdRejection(
                res,
                spawnErr,
                undefined,
                wd,
                deps.daemonLog,
              )
            ) {
              if (!isPreSpawnConflictError(spawnErr)) {
                await deleteCreatedSession(parsed.sessionId).catch(() => {});
              }
              return;
            }
            throw spawnErr;
          }
          spawnCompleted = true;

          if (preAdmissionAborted || isClientDisconnected(res)) {
            await cleanupSpawnedSession(session);
            return;
          }

          if (session.sessionId !== parsed.sessionId) {
            await cleanupSpawnedSession(session);
            res.status(500).json({
              code: 'session_id_not_honored',
              error: 'Agent did not honor the requested session id',
            });
            return;
          }

          assertRuntimeGenerationOpen?.();
          const relocated = await cwdInit.finalizeAfterSpawn(
            runtime.bridge,
            session,
            wd,
            async () => {
              await deleteCreatedSession(session.sessionId);
              spawnCompleted = false;
            },
            res,
            deps.daemonLog,
          );
          if (!relocated) return;

          if (session.modelApplied === false) {
            await deleteCreatedSession(session.sessionId).catch(() => {});
            spawnCompleted = false;
            res.status(422).json({
              code: 'MODEL_APPLY_FAILED',
              error: `Failed to apply requested model "${parsed.model}"`,
            });
            return;
          }

          if (
            session.sourcePersisted === false ||
            (session.sourceType ?? 'default') !== 'default'
          ) {
            await deleteCreatedSession(session.sessionId).catch(() => {});
            spawnCompleted = false;
            res.status(503).json({
              code: 'SOURCE_PERSISTENCE_FAILED',
              error: 'Failed to persist default session source metadata.',
            });
            return;
          }

          assertRuntimeGenerationOpen?.();
          if (preAdmissionAborted || isClientDisconnected(res)) {
            await cleanupSpawnedSession(session);
            return;
          }

          const mintedPromptId = `bp-${crypto.randomUUID()}`;
          const effectiveClientId =
            session.clientId ||
            requestedClientId ||
            `bootstrap:${crypto.randomUUID()}`;

          const admission = await deps.archiveCoordinator.runSharedMany(
            [parsed.sessionId],
            async (): Promise<SessionPromptAdmission | undefined> => {
              assertRuntimeGenerationOpen?.();
              if (preAdmissionAborted || isClientDisconnected(res)) {
                return undefined;
              }
              const preEnqueueLastEventId =
                runtime.bridge.getSessionLastEventId(parsed.sessionId);
              if (preEnqueueLastEventId !== 0) {
                throw new PreEnqueueCursorNonZeroError(preEnqueueLastEventId);
              }
              detachPreDisconnect();
              return withPrimedTranscriptTailUuid(
                runtime.bridge,
                parsed.sessionId,
                { value: undefined },
                () =>
                  admitSessionPrompt(
                    {
                      archiveCoordinator: deps.archiveCoordinator,
                      channelDeliveryAuthorizations:
                        deps.channelDeliveryAuthorizations,
                      daemonLog: deps.daemonLog,
                      promptDeadlineMs: deps.promptDeadlineMs,
                    },
                    {
                      runtime,
                      sessionId: parsed.sessionId,
                      promptId: mintedPromptId,
                      prompt: parsed.promptBlocks,
                      request: {},
                      classification: {
                        channelPrompt: false,
                        requestedChannelPrompt: false,
                      },
                      clientId: effectiveClientId,
                      localDesktopRequest: isLocalDesktopRequest(req),
                    },
                  ),
              );
            },
          );
          if (!admission) {
            await cleanupSpawnedSession(session);
            return;
          }
          promptAdmitted = true;
          if (!admission.deduplicated) {
            cwdInit.notifyFirstTurnSettled(
              admission.settled,
              deps.onFirstTurnSettled,
            );
          }

          let t4LlmRequestSentMs: number | undefined;
          if (
            !admission.deduplicated &&
            typeof runtime.bridge.waitForPromptLlmDispatch === 'function'
          ) {
            const waitAbort = new AbortController();
            const onSettled = () => waitAbort.abort();
            void admission.settled.then(onSettled, onSettled);
            try {
              const observed = await runtime.bridge.waitForPromptLlmDispatch(
                parsed.sessionId,
                admission.promptId,
                LLM_DISPATCH_WAIT_MS,
                waitAbort.signal,
              );
              if (
                typeof observed === 'number' &&
                Number.isSafeInteger(observed) &&
                observed > 0
              ) {
                t4LlmRequestSentMs = observed;
              }
            } catch {
              // Best-effort dispatch timing capture after admission.
            }
          }

          const receipt: BootstrapAndPromptReceipt = {
            sessionId: parsed.sessionId,
            promptId: admission.promptId,
            promptAttemptId: parsed.promptAttemptId,
            clientId: effectiveClientId,
            lastEventId: String(admission.lastEventId),
            eventEpoch: admission.eventEpoch,
            observedModel: parsed.model,
            observedMode: parsed.mode,
            sourceType: session.sourceType ?? 'default',
            sourcePersisted: session.sourcePersisted ?? true,
            t3_container_in_ms: t3ContainerInMs,
            ...(t4LlmRequestSentMs !== undefined
              ? { t4_llm_request_sent_ms: t4LlmRequestSentMs }
              : {}),
          };
          claim.commit(receipt);
          if (!isClientDisconnected(res) && !res.headersSent) {
            res.status(202).json(receipt);
          }
        } catch (err) {
          if (
            !promptAdmitted &&
            (spawnCompleted ||
              (spawnAttempted && !isPreSpawnConflictError(err)))
          ) {
            await deleteCreatedSession(parsed.sessionId).catch(() => {});
          }
          if (
            !res.headersSent &&
            !preAdmissionAborted &&
            !isClientDisconnected(res)
          ) {
            if (err instanceof PreEnqueueCursorNonZeroError) {
              res.status(503).json({
                code: 'PRE_ENQUEUE_CURSOR_NONZERO',
                error: err.message,
                lastEventId: String(err.lastEventId),
              });
            } else {
              deps.sendBridgeError(res, err, {
                route: 'POST /workspaces/:workspace/bootstrap-and-prompt',
                sessionId: parsed.sessionId,
              });
            }
          }
        } finally {
          detachPreDisconnect();
          if (!promptAdmitted) {
            claim?.rollback();
          }
          reservation?.release();
        }
      })();
      inFlightHandlers.add(work);
      try {
        await work;
      } finally {
        inFlightHandlers.delete(work);
      }
    },
  );

  return {
    handleFusedAttemptTurnLookup,
    async sealAndWait() {
      sealed = true;
      await Promise.all([
        Promise.allSettled([...inFlightHandlers]),
        attemptStore.waitForAllInFlight(),
      ]);
    },
  };
}
