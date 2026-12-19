/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Non-preemptive session start route for `/autofix-pr`:
// - POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start (selected-runtime)
// - POST /sessions/:sessionId/autofix-pr/start (live-session-owner)
// Validates workspace trust, generation currency, session ownership (never
// falling back to the primary runtime), and a strict zod payload, builds a
// canonical `/autofix-pr` command, and enqueues it via `admitSessionPrompt`
// with short-window idempotency deduplication.

import * as crypto from 'node:crypto';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
} from '@qwen-code/serve/support/config/session-id.js';
import { HOSTNAME_RE } from '@qwen-code/serve/support/commands/review/lib/gh-hostname.js';
import { z } from 'zod';
import { MAX_INSTRUCTIONS_CHARS } from '../../commands/autofix-pr/state.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { AutofixConcurrencyGate } from '../server/autofix-concurrency-gate.js';
import { canonicalPrKey } from '../server/autofix-central-driver.js';
import {
  applySessionModelTransient,
  listRuntimeRepairModels,
  PrRepairModelRouter,
  type RepairModelApplyResult,
} from '../server/pr-repair-model-router.js';
import { DEFAULT_AUTOFIX_PR_REPAIR_CONFIG } from '../server/pr-watch-config.js';
import {
  readAutofixWatch,
  withAutofixWatchIdentityLock,
} from '../server/autofix-watch-ownership.js';
import { prWatchIdentityFromUrl } from '../server/pr-watch-observation.js';
import { prWatchFileKey } from '../server/pr-watch-store.js';
import { lifecyclePrKey } from './pr-link-lifecycle.js';
import type { SendBridgeError } from '../server/error-response.js';
import { parseClientIdHeader, safeBody } from '../server/request-helpers.js';
import type { SessionArchiveCoordinator } from '../server/session-archive.js';
import { setDaemonTelemetryWorkspace } from '../server/telemetry.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParamAsync,
  sendGenerationClosedError,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { captureRuntimeGenerationAssertion } from './runtime-generation-assertion.js';
import {
  admitSessionPrompt,
  PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH,
} from './session-prompt-admission.js';
import {
  sendAmbiguousSessionOwnerResponse,
  sendSessionWorkspaceConflictResponse,
} from './session-routing-errors.js';
import { requireSessionRuntime } from './session-runtime.js';

export type AutofixPrStartMode = 'auto' | 'in_place' | 'worktree';

export const DEFAULT_AUTOFIX_PR_START_DEDUPE_WINDOW_MS = 10_000;
const MAX_DEDUPE_ENTRIES = 2048;
const IDEMPOTENCY_HEADER = 'idempotency-key';
const HEADER_KEY_PREFIX = 'autofix-pr-start:hdr:';
const WINDOW_KEY_PREFIX = 'autofix-pr-start:win:';
const MAX_HEADER_IDEMPOTENCY_KEY_LENGTH =
  PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH - HEADER_KEY_PREFIX.length;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNICODE_CONTROL_CHAR_RE = /\p{Cc}/u;
const PR_PATH_RE =
  /^\/((?!-)[A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,14})(?:\/(?:files|commits|checks)?)?\/?$/;

export const StartAutofixPrBodySchema = z
  .object({
    prUrl: z.string().trim().min(1).max(2048),
    prNumber: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
    mode: z.enum(['auto', 'in_place', 'worktree']).optional(),
    autonomous: z.boolean().optional(),
    auditOnStart: z.boolean().optional(),
    strict: z.boolean().optional(),
    instructions: z.string().max(MAX_INSTRUCTIONS_CHARS).optional(),
    modelServiceId: z
      .string()
      .max(512)
      .refine((value) => !UNICODE_CONTROL_CHAR_RE.test(value), {
        message: 'must not contain control characters',
      })
      .transform((value) => value.trim())
      .pipe(z.string().min(1).max(256))
      .optional(),
  })
  .strict();

export type StartAutofixPrBody = z.infer<typeof StartAutofixPrBodySchema>;

export interface ParsedAutofixPrUrl {
  prUrl: string;
  host: string;
  owner: string;
  repo: string;
  prNumber: number;
}

export function parseAutofixPrUrl(rawUrl: string): ParsedAutofixPrUrl | null {
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    /\s/.test(trimmed) ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.hostname.endsWith('.')) {
    return null;
  }
  if (!HOSTNAME_RE.test(parsed.hostname)) {
    return null;
  }
  const match = PR_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const owner = match[1]!;
  const repo = match[2]!;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return null;
  }
  const prNumber = Number(match[3]!);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    return null;
  }
  const lowerHost = parsed.hostname.toLowerCase();
  const foldedHost = lowerHost === 'www.github.com' ? 'github.com' : lowerHost;
  const canonicalHost = parsed.port
    ? `${foldedHost}:${parsed.port}`
    : foldedHost;
  const prUrl = `${parsed.protocol}//${canonicalHost}/${owner}/${repo}/pull/${prNumber}`;
  return { prUrl, host: canonicalHost, owner, repo, prNumber };
}

export function sanitizeAutofixPrInstructions(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function buildAutofixPrStartCommand(input: {
  prUrl: string;
  mode?: AutofixPrStartMode;
  autonomous?: boolean;
  auditOnStart?: boolean;
  strict?: boolean;
  instructions?: string;
}): string {
  const mode = input.mode ?? 'auto';
  const parts: string[] = ['/autofix-pr', input.prUrl];
  if (mode === 'auto') {
    parts.push('--auto-workspace', '--watch');
  } else if (mode === 'in_place') {
    parts.push('--in-place', '--watch');
  } else {
    parts.push('--watch');
  }
  if (input.autonomous === true) {
    parts.push('--autonomous');
  }
  if (input.auditOnStart === true) {
    parts.push('--audit-on-start');
  }
  if (input.strict === true) {
    parts.push('--strict');
  }
  const cleanedInstructions = sanitizeAutofixPrInstructions(input.instructions);
  if (cleanedInstructions !== undefined) {
    parts.push('--', cleanedInstructions);
  }
  return parts.join(' ');
}

interface DedupeEntry {
  key: string;
  expiresAt: number;
}

export interface StartDedupeStore {
  acquire(fingerprint: string): { key: string; created: boolean };
  releaseIfMatches(fingerprint: string, key: string): void;
}

export class SlidingStartDedupeStore implements StartDedupeStore {
  private readonly entries = new Map<string, DedupeEntry>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  acquire(fingerprint: string): { key: string; created: boolean } {
    const current = this.now();
    const existing = this.entries.get(fingerprint);
    if (existing && existing.expiresAt > current) {
      return { key: existing.key, created: false };
    }
    if (existing) {
      this.entries.delete(fingerprint);
    }
    this.pruneExpired(current);
    const key = `${WINDOW_KEY_PREFIX}${crypto.randomUUID()}`;
    this.entries.set(fingerprint, {
      key,
      expiresAt: current + this.windowMs,
    });
    while (this.entries.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return { key, created: true };
  }

  releaseIfMatches(fingerprint: string, key: string): void {
    if (this.entries.get(fingerprint)?.key === key) {
      this.entries.delete(fingerprint);
    }
  }

  private pruneExpired(current: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= current) {
        this.entries.delete(k);
      }
    }
  }
}

export interface AutofixPrStartApplySessionModelInput {
  runtime: WorkspaceRuntime;
  sessionId: string;
  prKey: string;
  modelServiceId?: string;
  clientId?: string;
}

export type AutofixPrStartApplySessionModelResult =
  | RepairModelApplyResult
  | { applied: true; modelServiceId: string }
  | { applied: false; reason: 'unconfigured' }
  | { applied: false; reason: string; message?: string };

export interface RegisterAutofixPrSessionStartRoutesDeps {
  strictSupported?: () => boolean;
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
  promptDeadlineMs?: number;
  dedupeWindowMs?: number;
  now?: () => number;
  dedupeStore?: StartDedupeStore;
  gate?: AutofixConcurrencyGate;
  repairModelRouter?: PrRepairModelRouter;
  applySessionModel?: (
    input: AutofixPrStartApplySessionModelInput,
  ) => Promise<AutofixPrStartApplySessionModelResult>;
}

function parseSessionIdParam(req: Request, res: Response): string | null {
  const raw =
    typeof req.params['sessionId'] === 'string' ? req.params['sessionId'] : '';
  const sessionId = normalizeSessionIdForLookup(raw.trim());
  if (!sessionId || !isValidSessionId(sessionId)) {
    res.status(400).json({
      error: '`sessionId` must be a valid session id',
      code: 'invalid_session_id',
    });
    return null;
  }
  return sessionId;
}

function parseOptionalIdempotencyHeader(
  req: Request,
  res: Response,
): string | undefined | null {
  const raw = req.headers[IDEMPOTENCY_HEADER];
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.length > MAX_HEADER_IDEMPOTENCY_KEY_LENGTH ||
    CONTROL_CHAR_RE.test(raw)
  ) {
    res.status(400).json({
      error: `\`${IDEMPOTENCY_HEADER}\` must be a non-empty string of at most ${MAX_HEADER_IDEMPOTENCY_KEY_LENGTH} characters without control characters`,
      code: 'invalid_idempotency_key',
    });
    return null;
  }
  return raw.trim();
}

function validateRequestPayload(
  req: Request,
  res: Response,
): { body: StartAutofixPrBody; urlInfo: ParsedAutofixPrUrl } | null {
  if (
    typeof req.body !== 'object' ||
    req.body === null ||
    Array.isArray(req.body)
  ) {
    res.status(400).json({
      error: 'Request body must be a JSON object',
      code: 'invalid_autofix_pr_start_body',
    });
    return null;
  }
  const parsed = StartAutofixPrBodySchema.safeParse(safeBody(req));
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues
        .map((issue) =>
          issue.path.length > 0
            ? `${issue.path.join('.')}: ${issue.message}`
            : issue.message,
        )
        .join('; '),
      code: 'invalid_autofix_pr_start_body',
    });
    return null;
  }
  const urlInfo = parseAutofixPrUrl(parsed.data.prUrl);
  if (!urlInfo) {
    res.status(400).json({
      error:
        '`prUrl` must be a valid pull request URL (https://<host>/<owner>/<repo>/pull/<number>)',
      code: 'invalid_pr_url',
    });
    return null;
  }
  if (
    parsed.data.prNumber !== undefined &&
    parsed.data.prNumber !== urlInfo.prNumber
  ) {
    res.status(400).json({
      error: `\`prNumber\` (${parsed.data.prNumber}) does not match \`prUrl\` pull request #${urlInfo.prNumber}`,
      code: 'pr_number_mismatch',
    });
    return null;
  }
  return { body: parsed.data, urlInfo };
}

export function registerAutofixPrSessionStartRoutes(
  app: Application,
  deps: RegisterAutofixPrSessionStartRoutesDeps,
): void {
  const {
    workspaceRegistry,
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
    promptDeadlineMs,
  } = deps;
  const gate = deps.gate ?? new AutofixConcurrencyGate();
  const defaultRouter =
    deps.repairModelRouter ??
    new PrRepairModelRouter(DEFAULT_AUTOFIX_PR_REPAIR_CONFIG);
  const applySessionModel =
    deps.applySessionModel ??
    ((input: AutofixPrStartApplySessionModelInput) =>
      defaultRouter.selectAndApplySessionModel({
        runtime: input.runtime,
        sessionId: input.sessionId,
        prKey: input.prKey,
        ...(input.modelServiceId !== undefined
          ? { explicitModelServiceId: input.modelServiceId }
          : {}),
        listAvailableModels: listRuntimeRepairModels,
        setSessionModel: (targetRuntime, targetSessionId, modelId) =>
          applySessionModelTransient(targetRuntime, targetSessionId, modelId, {
            ...(input.clientId !== undefined
              ? { clientId: input.clientId }
              : {}),
          }),
      }));
  const starts = new Map<
    string,
    { fingerprint: string; promptId: string; runtime: WorkspaceRuntime }
  >();
  const switchingPrKeys = new Set<string>();
  const dedupeStore =
    deps.dedupeStore ??
    new SlidingStartDedupeStore(
      deps.dedupeWindowMs ?? DEFAULT_AUTOFIX_PR_START_DEDUPE_WINDOW_MS,
      deps.now ?? Date.now,
    );

  const admitStart = async (
    req: Request,
    res: Response,
    route: string,
    sessionId: string,
    runtime: WorkspaceRuntime,
  ): Promise<void> => {
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return;
    const headerRaw = parseOptionalIdempotencyHeader(req, res);
    if (headerRaw === null) return;
    const payload = validateRequestPayload(req, res);
    if (!payload) return;

    const { body, urlInfo } = payload;
    if (body.strict && !deps.strictSupported?.()) {
      res.status(501).json({
        code: 'audit_disabled',
        error: 'Strict requires the central driver and post-fix audit.',
      });
      return;
    }
    const command = buildAutofixPrStartCommand({
      prUrl: urlInfo.prUrl,
      mode: body.mode,
      autonomous: body.autonomous,
      auditOnStart: body.auditOnStart,
      strict: body.strict,
      instructions: body.instructions,
    });

    const assertCurrent = captureRuntimeGenerationAssertion(
      workspaceRegistry,
      runtime,
    );
    const fingerprint =
      body.modelServiceId !== undefined
        ? `${runtime.workspaceId}\0${sessionId}\0${command}\0${body.modelServiceId}`
        : `${runtime.workspaceId}\0${sessionId}\0${command}`;
    // Bind the client key to this payload: the same header value reused for
    // another PR must not hit the first admission's receipt and echo a
    // command that was never enqueued.
    const headerIdempotencyKey =
      headerRaw === undefined
        ? undefined
        : `${HEADER_KEY_PREFIX}${crypto
            .createHash('sha256')
            .update(`${headerRaw}\0${fingerprint}`)
            .digest('hex')}`;

    try {
      type AdmitOutcome =
        | { kind: 'busy' }
        | {
            kind: 'model_failed';
            status: number;
            code: string;
            reason: string;
            error: string;
          }
        | {
            kind: 'admitted';
            promptId: string;
            deduplicated: boolean;
            appliedModelServiceId?: string;
          };

      const outcome: AdmitOutcome = await archiveCoordinator.runSharedMany(
        [sessionId],
        async () => {
          const fallbackPr = {
            host: urlInfo.host,
            repo: `${urlInfo.owner}/${urlInfo.repo}`,
            number: urlInfo.prNumber,
          };
          const parsedPr = prWatchIdentityFromUrl(urlInfo.prUrl);
          const nativeSupported =
            parsedPr !== undefined &&
            lifecyclePrKey(urlInfo.prUrl) === prWatchFileKey(parsedPr);
          const prKey = canonicalPrKey(nativeSupported ? parsedPr : fallbackPr);
          const checkOwnershipAndActive = (
            native: Awaited<ReturnType<typeof readAutofixWatch>>,
          ): AdmitOutcome | undefined => {
            const owner =
              native && !native.disabled
                ? native
                : gate.registeredOwner?.(prKey);
            if (
              owner &&
              (owner.workspaceId !== runtime.workspaceId ||
                owner.sessionId !== sessionId)
            ) {
              return { kind: 'busy' };
            }
            const active = starts.get(prKey);
            if (active) {
              return active.runtime === runtime &&
                active.fingerprint === fingerprint
                ? {
                    kind: 'admitted',
                    deduplicated: true,
                    promptId: active.promptId,
                  }
                : { kind: 'busy' };
            }
            if (owner?.task || !gate.canStartImmediately(prKey)) {
              return { kind: 'busy' };
            }
            return undefined;
          };

          if (switchingPrKeys.has(prKey)) {
            return { kind: 'busy' };
          }
          const preflightNative = nativeSupported
            ? await readAutofixWatch(parsedPr)
            : undefined;
          assertCurrent?.();
          const preflightOutcome = checkOwnershipAndActive(preflightNative);
          if (preflightOutcome) {
            return preflightOutcome;
          }

          const windowKey =
            headerIdempotencyKey === undefined
              ? dedupeStore.acquire(fingerprint)
              : undefined;
          const idempotencyKey = headerIdempotencyKey ?? windowKey!.key;
          let rolledBack = false;
          const rollback = () => {
            if (rolledBack) return;
            rolledBack = true;
            if (windowKey?.created) {
              dedupeStore.releaseIfMatches(fingerprint, windowKey.key);
            }
          };

          let appliedModelServiceId: string | undefined;
          if (headerIdempotencyKey !== undefined || windowKey?.created) {
            if (switchingPrKeys.has(prKey)) {
              rollback();
              return { kind: 'busy' };
            }
            switchingPrKeys.add(prKey);
            let modelResult: AutofixPrStartApplySessionModelResult;
            try {
              modelResult = await applySessionModel({
                runtime,
                sessionId,
                prKey,
                ...(body.modelServiceId !== undefined
                  ? { modelServiceId: body.modelServiceId }
                  : {}),
                ...(clientId !== undefined ? { clientId } : {}),
              });
            } catch (err) {
              rollback();
              throw err;
            } finally {
              switchingPrKeys.delete(prKey);
            }
            try {
              assertCurrent?.();
            } catch (err) {
              rollback();
              throw err;
            }
            if (modelResult.applied) {
              appliedModelServiceId = modelResult.modelServiceId;
            } else if (modelResult.reason !== 'unconfigured') {
              rollback();
              const reason = modelResult.reason;
              const status =
                reason === 'model_not_registered' ||
                reason === 'invalid_model_service_id'
                  ? 400
                  : reason === 'rate_limited'
                    ? 429
                    : reason === 'aborted'
                      ? 409
                      : 502;
              const code =
                reason === 'model_not_registered' ||
                reason === 'invalid_model_service_id'
                  ? 'invalid_model_service_id'
                  : 'model_switch_failed';
              return {
                kind: 'model_failed',
                status,
                code,
                reason,
                error:
                  ('message' in modelResult && modelResult.message) ||
                  `Failed to switch session model (${reason})`,
              };
            }
          }

          const admitBody = async (): Promise<AdmitOutcome> => {
            try {
              const native = nativeSupported
                ? await readAutofixWatch(parsedPr)
                : undefined;
              assertCurrent?.();
              const lockedOutcome = checkOwnershipAndActive(native);
              if (lockedOutcome) {
                rollback();
                return lockedOutcome;
              }
              const receipt = admitSessionPrompt(
                {
                  archiveCoordinator,
                  daemonLog,
                  promptDeadlineMs,
                },
                {
                  runtime,
                  sessionId,
                  prompt: [{ type: 'text', text: command }],
                  request: {},
                  classification: {
                    channelPrompt: false,
                    submittedPrompt: command,
                    requestedChannelPrompt: false,
                  },
                  idempotencyKey,
                  onTurnFailed: rollback,
                  ...(clientId !== undefined ? { clientId } : {}),
                },
              );
              if (!receipt.deduplicated) {
                starts.set(prKey, {
                  fingerprint,
                  promptId: receipt.promptId,
                  runtime,
                });
                const settledCleanup = receipt.settled.finally(() =>
                  starts.delete(prKey),
                );
                void settledCleanup.catch(() => undefined);
                gate.enqueue(
                  {
                    prKey,
                    sessionId,
                    workspaceCwd: runtime.workspaceCwd,
                    reason: 'start',
                  },
                  () => settledCleanup,
                );
              }
              return {
                kind: 'admitted',
                promptId: receipt.promptId,
                deduplicated: receipt.deduplicated,
                ...(appliedModelServiceId !== undefined
                  ? { appliedModelServiceId }
                  : {}),
              };
            } catch (err) {
              rollback();
              throw err;
            }
          };
          try {
            return await (nativeSupported
              ? withAutofixWatchIdentityLock(parsedPr, admitBody)
              : admitBody());
          } catch (err) {
            rollback();
            throw err;
          }
        },
      );

      if (outcome.kind === 'busy') {
        res.status(409).json({
          code: 'autofix_pr_busy',
          error: 'Watch already active or repair gate unavailable.',
        });
        return;
      }
      if (outcome.kind === 'model_failed') {
        res.status(outcome.status).json({
          code: outcome.code,
          reason: outcome.reason,
          error: outcome.error,
        });
        return;
      }
      res.status(200).json({
        ok: true,
        sessionId,
        prUrl: urlInfo.prUrl,
        prNumber: urlInfo.prNumber,
        command,
        admitted: true,
        promptId: outcome.promptId,
        ...(outcome.deduplicated ? { deduplicated: true } : {}),
        ...(outcome.appliedModelServiceId !== undefined
          ? { modelServiceId: outcome.appliedModelServiceId }
          : {}),
      });
    } catch (err) {
      if (sendGenerationClosedError(res, err)) {
        return;
      }
      sendBridgeError(res, err, { route, sessionId });
    }
  };

  // Selected-runtime scoped: strictly bound to `:workspace`, never falls back
  // to the primary runtime.
  app.post(
    '/workspaces/:workspace/sessions/:sessionId/autofix-pr/start',
    mutate({ strict: true }),
    async (req, res) => {
      const route =
        'POST /workspaces/:workspace/sessions/:sessionId/autofix-pr/start';
      const sessionId = parseSessionIdParam(req, res);
      if (sessionId === null) return;
      const runtime = await resolveWorkspaceRuntimeFromParamAsync(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (isInternalWorkspaceRuntime(runtime)) {
        res.status(400).json({
          error: 'This action is not supported in a standalone session.',
          code: 'unsupported_action',
          sessionId,
          route,
        });
        return;
      }
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;

      const liveOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
      if (liveOwner.kind === 'unavailable') {
        sendWorkspaceRuntimeUnavailable(res);
        return;
      }
      if (liveOwner.kind === 'ambiguous') {
        sendAmbiguousSessionOwnerResponse(
          res,
          route,
          sessionId,
          liveOwner.runtimes,
          daemonLog,
        );
        return;
      }
      if (
        liveOwner.kind === 'found' &&
        liveOwner.runtime.workspaceId !== runtime.workspaceId
      ) {
        sendSessionWorkspaceConflictResponse(
          res,
          route,
          sessionId,
          runtime,
          liveOwner.runtime,
          daemonLog,
        );
        return;
      }
      if (liveOwner.kind === 'not_found') {
        res.status(404).json({
          error: `Session "${sessionId}" not found in workspace "${runtime.workspaceCwd}".`,
          code: 'session_not_found',
          sessionId,
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
        });
        return;
      }

      await admitStart(req, res, route, sessionId, runtime);
    },
  );

  // Live-session-owner scoped: resolves the owning live runtime directly
  // without persisted primary fallback.
  app.post(
    '/sessions/:sessionId/autofix-pr/start',
    mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /sessions/:sessionId/autofix-pr/start';
      const sessionId = parseSessionIdParam(req, res);
      if (sessionId === null) return;
      const runtime = requireSessionRuntime({
        sessionId,
        route,
        res,
        workspaceRegistry,
        daemonLog,
        allowPersistedPrimaryFallback: false,
      });
      if (!runtime) return;
      if (isInternalWorkspaceRuntime(runtime)) {
        res.status(400).json({
          error: 'This action is not supported in a standalone session.',
          code: 'unsupported_action',
          sessionId,
          route,
        });
        return;
      }
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;

      // Single-workspace registries use the primary runtime as the default
      // requireSessionRuntime fallback; an unknown session id must not slip
      // past the live-owner boundary.
      const liveOwner = workspaceRegistry.resolveLiveSessionOwner(sessionId);
      if (liveOwner.kind === 'unavailable') {
        sendWorkspaceRuntimeUnavailable(res);
        return;
      }
      if (liveOwner.kind === 'ambiguous') {
        sendAmbiguousSessionOwnerResponse(
          res,
          route,
          sessionId,
          liveOwner.runtimes,
          daemonLog,
        );
        return;
      }
      if (liveOwner.kind === 'not_found') {
        res.status(404).json({
          error: `Session "${sessionId}" not found in workspace "${runtime.workspaceCwd}".`,
          code: 'session_not_found',
          sessionId,
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
        });
        return;
      }
      if (liveOwner.runtime.workspaceId !== runtime.workspaceId) {
        sendSessionWorkspaceConflictResponse(
          res,
          route,
          sessionId,
          runtime,
          liveOwner.runtime,
          daemonLog,
        );
        return;
      }
      await admitStart(req, res, route, sessionId, runtime);
    },
  );
}
