/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { request as httpRequest } from 'node:http';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core';
import {
  parseManagedLocalJavaUrl,
  signedManagedHeaders,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
} from './workspace-registry.js';
import {
  captureWorkspaceEntryCurrency,
  isPortableAbsolutePath,
  MAX_SELECTOR_CHARS,
  resolveWorkspaceEntryBySelectorAsync,
} from './workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';
import {
  CONTROL_CHAR_RE,
  extractLocalSessionForkSummary,
  isValidForkSessionId,
  jsonSerializedByteLength,
  ManagedLocalForkError,
  MAX_FORK_HANDOFF_BYTES,
  MIN_FORK_HANDOFF_BYTES,
  openRegularTranscriptReadOnly,
  sanitizeHandoffControlChars,
  type LocalSessionForkExtraction,
  type ManagedForkDeliveryMode,
  type ManagedForkWorkspaceOption,
  type ManagedTargetWorkspaceMatchReason,
} from './managed-local-fork-extractor.js';

export * from './managed-local-fork-extractor.js';

const MAX_TITLE_CHARS = 128;
const MAX_MANAGED_WORKSPACE_PAGES = 5;
const MANAGED_WORKSPACE_PAGE_LIMIT = 100;
const MANAGED_UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024;
const SAFE_IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;
const SAFE_WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function normalizePathForMatch(raw: string): string {
  const trimmed = raw.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed)) {
    return path.win32
      .normalize(trimmed)
      .replace(/[\\/]+$/, '')
      .toLowerCase();
  }
  const resolved = path.resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

export function matchManagedTargetWorkspace(
  sourceCwd: string,
  workspaces: readonly ManagedForkWorkspaceOption[],
  defaultWorkspaceId?: string | null,
): {
  matchedWorkspaceId: string | null;
  recommendedWorkspaceId: string | null;
  matchReason: ManagedTargetWorkspaceMatchReason;
} {
  const creatable = workspaces.filter(
    (ws) => ws.state === 'active' && ws.canCreateSession,
  );
  if (creatable.length === 0) {
    return {
      matchedWorkspaceId: null,
      recommendedWorkspaceId: null,
      matchReason: 'none',
    };
  }

  const normalizedSource = normalizePathForMatch(sourceCwd);
  const exactPathMatches = creatable.filter(
    (ws) =>
      typeof ws.localPath === 'string' &&
      ws.localPath.trim().length > 0 &&
      normalizePathForMatch(ws.localPath) === normalizedSource,
  );
  if (exactPathMatches.length === 1) {
    const matched = exactPathMatches[0]!.workspaceId;
    return {
      matchedWorkspaceId: matched,
      recommendedWorkspaceId: matched,
      matchReason: 'exact_path',
    };
  }

  const sourceBaseName = path.basename(normalizedSource).trim();
  if (sourceBaseName) {
    const exactNameMatches = creatable.filter(
      (ws) => ws.displayName.trim() === sourceBaseName,
    );
    if (exactNameMatches.length === 1) {
      const matched = exactNameMatches[0]!.workspaceId;
      return {
        matchedWorkspaceId: matched,
        recommendedWorkspaceId: matched,
        matchReason: 'display_name',
      };
    }
    const lowerSource = sourceBaseName.toLowerCase();
    const ciNameMatches = creatable.filter(
      (ws) => ws.displayName.trim().toLowerCase() === lowerSource,
    );
    if (ciNameMatches.length === 1) {
      const matched = ciNameMatches[0]!.workspaceId;
      return {
        matchedWorkspaceId: matched,
        recommendedWorkspaceId: matched,
        matchReason: 'display_name',
      };
    }
  }

  if (
    defaultWorkspaceId &&
    creatable.some((ws) => ws.workspaceId === defaultWorkspaceId)
  ) {
    return {
      matchedWorkspaceId: null,
      recommendedWorkspaceId: defaultWorkspaceId,
      matchReason: 'default',
    };
  }

  return {
    matchedWorkspaceId: null,
    recommendedWorkspaceId: creatable[0]!.workspaceId,
    matchReason: 'none',
  };
}

interface ManagedUpstreamResponse {
  status: number;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
}

async function callManagedUpstreamJson(
  java: URL,
  options: ManagedLocalWebOptions,
  request: {
    path: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  },
): Promise<ManagedUpstreamResponse> {
  const body = Buffer.from(JSON.stringify(request.payload), 'utf8');
  const headers: Record<string, string> = {
    ...signedManagedHeaders({
      method: 'POST',
      path: request.path,
      body,
      signingKey: options.signingKey,
      tenantId: options.tenantId,
      actorId: options.actorId,
      idempotencyKey: request.idempotencyKey,
    }),
    'content-type': 'application/json',
    accept: 'application/json',
    'content-length': String(body.byteLength),
  };

  return new Promise<ManagedUpstreamResponse>((resolve, reject) => {
    const req = httpRequest(
      java,
      {
        method: 'POST',
        path: request.path,
        headers,
        timeout: MANAGED_UPSTREAM_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_UPSTREAM_RESPONSE_BYTES) {
            res.destroy();
            reject(
              new ManagedLocalForkError(
                'managed_service_invalid_response',
                502,
                'Managed service returned an oversized response.',
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = null;
          if (text.trim().length > 0) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = { raw: text.slice(0, 256) };
            }
          }
          resolve({
            status: res.statusCode ?? 502,
            body: parsed,
            headers: res.headers,
          });
        });
        res.on('error', () => {
          reject(
            new ManagedLocalForkError(
              'managed_service_unavailable',
              502,
              'Managed service closed the connection unexpectedly.',
            ),
          );
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(
        new ManagedLocalForkError(
          'managed_service_timeout',
          504,
          'Timed out waiting for Managed service response.',
        ),
      );
    });
    req.on('error', () => {
      reject(
        new ManagedLocalForkError(
          'managed_service_unavailable',
          502,
          'Managed service is unavailable.',
        ),
      );
    });
    req.end(body);
  });
}

function parseWorkspaceOption(raw: unknown): ManagedForkWorkspaceOption | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const workspaceId = obj['workspaceId'];
  const displayName = obj['displayName'];
  const state = obj['state'];
  const canCreateSession = obj['canCreateSession'];
  if (
    typeof workspaceId !== 'string' ||
    !workspaceId.trim() ||
    typeof displayName !== 'string' ||
    typeof state !== 'string' ||
    typeof canCreateSession !== 'boolean'
  ) {
    return null;
  }
  const localPathCandidate =
    typeof obj['localPath'] === 'string'
      ? obj['localPath']
      : typeof obj['hostPath'] === 'string'
        ? obj['hostPath']
        : typeof obj['cwd'] === 'string'
          ? obj['cwd']
          : undefined;
  return {
    workspaceId: workspaceId.trim(),
    displayName,
    state,
    canCreateSession,
    defaultCwdRelative:
      typeof obj['defaultCwdRelative'] === 'string' &&
      obj['defaultCwdRelative'].trim().length > 0
        ? obj['defaultCwdRelative'].trim()
        : '.',
    canSelectDirectory: obj['canSelectDirectory'] === true,
    ...(localPathCandidate && localPathCandidate.trim().length > 0
      ? { localPath: localPathCandidate.trim() }
      : {}),
  };
}

async function queryManagedWorkspaces(
  java: URL,
  options: ManagedLocalWebOptions,
): Promise<{
  workspaces: ManagedForkWorkspaceOption[];
  defaultWorkspaceId: string | null;
}> {
  const byId = new Map<string, ManagedForkWorkspaceOption>();
  let defaultWorkspaceId: string | null = null;
  let cursor: string | undefined;

  for (let page = 0; page < MAX_MANAGED_WORKSPACE_PAGES; page += 1) {
    const response = await callManagedUpstreamJson(java, options, {
      path: '/api/agent/web-shell/v1/workspaces/query',
      payload: {
        limit: MANAGED_WORKSPACE_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      },
    });
    if (response.status < 200 || response.status >= 300) {
      throw extractUpstreamError(
        response,
        'managed_workspaces_query_failed',
        'Failed to query Managed workspaces.',
      );
    }
    const body =
      response.body && typeof response.body === 'object'
        ? (response.body as Record<string, unknown>)
        : {};
    const list = Array.isArray(body['data']) ? body['data'] : [];
    for (const item of list) {
      const parsed = parseWorkspaceOption(item);
      if (parsed && !byId.has(parsed.workspaceId)) {
        byId.set(parsed.workspaceId, parsed);
      }
    }
    if (defaultWorkspaceId === null) {
      const def = parseWorkspaceOption(body['defaultWorkspace']);
      if (def) {
        defaultWorkspaceId = def.workspaceId;
        if (!byId.has(def.workspaceId)) {
          byId.set(def.workspaceId, def);
        }
      }
    }
    const hasMore = body['hasMore'] === true;
    const nextCursor =
      typeof body['nextCursor'] === 'string' && body['nextCursor'].trim()
        ? body['nextCursor'].trim()
        : undefined;
    if (!hasMore || !nextCursor) break;
    cursor = nextCursor;
  }

  return {
    workspaces: Array.from(byId.values()),
    defaultWorkspaceId,
  };
}

function extractUpstreamError(
  response: ManagedUpstreamResponse,
  fallbackCode: string,
  fallbackMessage: string,
): ManagedLocalForkError {
  const body =
    response.body && typeof response.body === 'object'
      ? (response.body as Record<string, unknown>)
      : {};
  const nestedError =
    body['error'] && typeof body['error'] === 'object'
      ? (body['error'] as Record<string, unknown>)
      : undefined;
  const rawCode =
    typeof body['code'] === 'string'
      ? body['code']
      : typeof nestedError?.['code'] === 'string'
        ? nestedError['code']
        : typeof body['error'] === 'string'
          ? body['error']
          : fallbackCode;
  const rawMessage =
    typeof body['message'] === 'string'
      ? body['message']
      : typeof nestedError?.['message'] === 'string'
        ? nestedError['message']
        : fallbackMessage;
  const status =
    response.status >= 400 && response.status < 600 ? response.status : 502;
  return new ManagedLocalForkError(
    rawCode,
    status,
    sanitizeHandoffControlChars(rawMessage).slice(0, 300) || fallbackMessage,
    response.status,
  );
}

function parseArchiveStateParam(
  value: unknown,
): SessionArchiveState | undefined {
  if (value === undefined) return undefined;
  if (value === 'active' || value === 'archived') return value;
  throw new ManagedLocalForkError(
    'invalid_archive_state',
    400,
    '`sourceArchiveState` must be `active` or `archived`.',
  );
}

function parseCwdRelativeParam(value: unknown): string {
  if (value === undefined || value === null || value === '') return '.';
  if (typeof value !== 'string') {
    throw new ManagedLocalForkError(
      'invalid_target_cwd',
      400,
      '`targetCwdRelative` must be a relative path string.',
    );
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.') return '.';
  if (
    trimmed.length > 512 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new ManagedLocalForkError(
      'invalid_target_cwd',
      400,
      '`targetCwdRelative` must be a safe relative path within the target workspace.',
    );
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..' || seg.length === 0)) {
    throw new ManagedLocalForkError(
      'invalid_target_cwd',
      400,
      '`targetCwdRelative` must not contain parent-directory traversal segments.',
    );
  }
  return segments.join('/');
}

function extractRequestIdempotencyKey(
  req: Request,
  body: Record<string, unknown>,
): string {
  let headerCount = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === 'idempotency-key') {
      headerCount += 1;
    }
  }
  if (headerCount > 1) {
    throw new ManagedLocalForkError(
      'invalid_idempotency_key',
      400,
      'Duplicate Idempotency-Key headers are not allowed.',
    );
  }
  const headerValue = req.get('idempotency-key')?.trim();
  const bodyRaw = body['idempotencyKey'];
  if (bodyRaw !== undefined && typeof bodyRaw !== 'string') {
    throw new ManagedLocalForkError(
      'invalid_idempotency_key',
      400,
      '`idempotencyKey` must be a string.',
    );
  }
  const bodyValue = typeof bodyRaw === 'string' ? bodyRaw.trim() : undefined;
  if (headerValue && bodyValue && headerValue !== bodyValue) {
    throw new ManagedLocalForkError(
      'invalid_idempotency_key',
      400,
      'Idempotency-Key header and body `idempotencyKey` must match.',
    );
  }
  const resolved = headerValue || bodyValue;
  if (!resolved) {
    throw new ManagedLocalForkError(
      'idempotency_key_required',
      400,
      'An Idempotency-Key is required to fork into Managed.',
    );
  }
  if (!SAFE_IDEMPOTENCY_KEY_RE.test(resolved)) {
    throw new ManagedLocalForkError(
      'invalid_idempotency_key',
      400,
      'Idempotency-Key must contain 1-128 visible ASCII characters.',
    );
  }
  return resolved;
}

async function resolveTrustedSourceWorkspace(
  registry: WorkspaceRegistry,
  selector: unknown,
  isPrimaryWorkspaceTrusted?: () => boolean,
): Promise<{
  entry: WorkspaceEntry;
  runtime: NonNullable<WorkspaceEntry['current']>['runtime'];
  isCurrent: () => boolean;
}> {
  if (
    typeof selector !== 'string' ||
    selector.trim().length === 0 ||
    selector.length > MAX_SELECTOR_CHARS ||
    CONTROL_CHAR_RE.test(selector)
  ) {
    throw new ManagedLocalForkError(
      'workspace_required',
      400,
      'A valid `sourceWorkspace` selector is required.',
    );
  }
  const trimmed = selector.trim();

  // Check for ambiguity across registered entries before picking a single match.
  if (isPortableAbsolutePath(trimmed)) {
    const normalized = normalizePathForMatch(trimmed);
    const matching = registry
      .listEntries()
      .filter(
        (candidate) =>
          !candidate.internal &&
          candidate.state !== 'removed' &&
          normalizePathForMatch(candidate.workspaceCwd) === normalized,
      );
    if (matching.length > 1) {
      throw new ManagedLocalForkError(
        'workspace_ambiguous',
        409,
        'The requested source workspace selector matches multiple registered workspaces.',
      );
    }
  }

  const entry = await resolveWorkspaceEntryBySelectorAsync(registry, trimmed);
  if (!entry || entry.internal) {
    throw new ManagedLocalForkError(
      'workspace_not_found',
      404,
      'Source workspace is not registered with this daemon.',
    );
  }

  if (entry.state === 'removed') {
    throw new ManagedLocalForkError(
      'workspace_removed',
      410,
      'Source workspace has been removed.',
    );
  }
  if (entry.state === 'draining') {
    throw new ManagedLocalForkError(
      'workspace_draining',
      409,
      'Source workspace is draining and cannot be forked.',
    );
  }
  if (entry.state !== 'active' || !entry.current) {
    throw new ManagedLocalForkError(
      'workspace_runtime_unavailable',
      503,
      'Source workspace runtime is not active.',
    );
  }

  const currency = captureWorkspaceEntryCurrency(registry, entry);
  const runtime = entry.current.runtime;
  const trusted =
    entry.primary && isPrimaryWorkspaceTrusted
      ? isPrimaryWorkspaceTrusted()
      : runtime.trusted;
  if (!trusted) {
    throw new ManagedLocalForkError(
      'workspace_untrusted',
      403,
      'Untrusted workspaces cannot be forked to Managed.',
    );
  }
  if (!currency.isCurrent()) {
    throw new ManagedLocalForkError(
      'workspace_runtime_unavailable',
      503,
      'Source workspace runtime changed during resolution.',
    );
  }

  return { entry, runtime, isCurrent: currency.isCurrent };
}

async function extractFromTrustedWorkspace(options: {
  runtime: NonNullable<WorkspaceEntry['current']>['runtime'];
  isCurrent: () => boolean;
  sessionId: string;
  archiveState?: SessionArchiveState;
  maxBytes?: number;
}): Promise<{
  extraction: LocalSessionForkExtraction;
  archiveState: SessionArchiveState;
}> {
  const sessionService = createWorkspaceRuntimeSessionService(options.runtime);
  const statesToTry: SessionArchiveState[] = options.archiveState
    ? [options.archiveState]
    : ['active', 'archived'];

  let lastNotFound: ManagedLocalForkError | undefined;
  for (const state of statesToTry) {
    if (!options.isCurrent()) {
      throw new ManagedLocalForkError(
        'workspace_runtime_unavailable',
        503,
        'Source workspace became unavailable during extraction.',
      );
    }
    const chatsDir = sessionService.getChatsDirForArchiveState(state);
    try {
      const extraction = await extractLocalSessionForkSummary({
        chatsDir,
        sessionId: options.sessionId,
        maxBytes: options.maxBytes,
      });
      if (!options.isCurrent()) {
        throw new ManagedLocalForkError(
          'workspace_runtime_unavailable',
          503,
          'Source workspace became unavailable during extraction.',
        );
      }
      return { extraction, archiveState: state };
    } catch (error) {
      if (
        error instanceof ManagedLocalForkError &&
        error.code === 'session_not_found' &&
        !options.archiveState
      ) {
        lastNotFound = error;
        continue;
      }
      throw error;
    }
  }
  throw (
    lastNotFound ??
    new ManagedLocalForkError(
      'session_not_found',
      404,
      `Local session '${options.sessionId}' was not found in the selected workspace.`,
    )
  );
}

async function verifySourceSessionReadableOnly(options: {
  runtime: NonNullable<WorkspaceEntry['current']>['runtime'];
  isCurrent: () => boolean;
  sessionId: string;
  archiveState?: SessionArchiveState;
}): Promise<SessionArchiveState> {
  const sessionService = createWorkspaceRuntimeSessionService(options.runtime);
  const statesToTry: SessionArchiveState[] = options.archiveState
    ? [options.archiveState]
    : ['active', 'archived'];

  let lastNotFound: ManagedLocalForkError | undefined;
  for (const state of statesToTry) {
    const chatsDir = sessionService.getChatsDirForArchiveState(state);
    try {
      const { handle } = await openRegularTranscriptReadOnly(
        chatsDir,
        options.sessionId,
      );
      await handle.close().catch(() => {});
      if (!options.isCurrent()) {
        throw new ManagedLocalForkError(
          'workspace_runtime_unavailable',
          503,
          'Source workspace became unavailable during verification.',
        );
      }
      return state;
    } catch (error) {
      if (
        error instanceof ManagedLocalForkError &&
        error.code === 'session_not_found' &&
        !options.archiveState
      ) {
        lastNotFound = error;
        continue;
      }
      throw error;
    }
  }
  throw (
    lastNotFound ??
    new ManagedLocalForkError(
      'session_not_found',
      404,
      `Local session '${options.sessionId}' was not found in the selected workspace.`,
    )
  );
}

function sendForkError(res: Response, error: unknown): void {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  if (error instanceof ManagedLocalForkError) {
    res.status(error.status).json({
      error: error.code,
      message: error.message,
      ...(error.upstreamStatus === undefined
        ? {}
        : { upstreamStatus: error.upstreamStatus }),
    });
    return;
  }
  res.status(500).json({
    error: 'internal_error',
    message: 'Unexpected error while forking local session to Managed.',
  });
}

function requireJsonObjectBody(req: Request): Record<string, unknown> {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw new ManagedLocalForkError(
      'invalid_request',
      400,
      'Request body must be a JSON object.',
    );
  }
  return req.body as Record<string, unknown>;
}

export interface MountManagedLocalForkDeps {
  managedLocalWeb: ManagedLocalWebOptions;
  workspaceRegistry: WorkspaceRegistry;
  isPrimaryWorkspaceTrusted?: () => boolean;
}

export function mountManagedLocalForkRoutes(
  app: Application,
  deps: MountManagedLocalForkDeps,
): void {
  const java = parseManagedLocalJavaUrl(deps.managedLocalWeb.javaUrl);

  const ensureDualTrackEnabled = () => {
    if (deps.managedLocalWeb.managedOnly) {
      throw new ManagedLocalForkError(
        'local_sessions_disabled',
        409,
        'Local session fork is unavailable in managed-only mode.',
      );
    }
  };

  app.post('/managed/local/fork-preview', async (req, res) => {
    try {
      ensureDualTrackEnabled();
      const body = requireJsonObjectBody(req);
      const sourceSessionId = body['sourceSessionId'];
      if (!isValidForkSessionId(sourceSessionId)) {
        throw new ManagedLocalForkError(
          'invalid_session_id',
          400,
          'A valid `sourceSessionId` is required.',
        );
      }
      const archiveState = parseArchiveStateParam(body['sourceArchiveState']);
      let maxBytes: number | undefined;
      if (body['maxBytes'] !== undefined) {
        if (
          typeof body['maxBytes'] !== 'number' ||
          !Number.isInteger(body['maxBytes']) ||
          body['maxBytes'] < MIN_FORK_HANDOFF_BYTES ||
          body['maxBytes'] > MAX_FORK_HANDOFF_BYTES
        ) {
          throw new ManagedLocalForkError(
            'invalid_max_bytes',
            400,
            `\`maxBytes\` must be an integer between ${MIN_FORK_HANDOFF_BYTES} and ${MAX_FORK_HANDOFF_BYTES}.`,
          );
        }
        maxBytes = body['maxBytes'];
      }

      const resolved = await resolveTrustedSourceWorkspace(
        deps.workspaceRegistry,
        body['sourceWorkspace'],
        deps.isPrimaryWorkspaceTrusted,
      );
      const [{ extraction, archiveState: resolvedArchiveState }, managedList] =
        await Promise.all([
          extractFromTrustedWorkspace({
            runtime: resolved.runtime,
            isCurrent: resolved.isCurrent,
            sessionId: sourceSessionId,
            archiveState,
            maxBytes,
          }),
          queryManagedWorkspaces(java, deps.managedLocalWeb),
        ]);

      const match = matchManagedTargetWorkspace(
        resolved.runtime.workspaceCwd,
        managedList.workspaces,
        managedList.defaultWorkspaceId,
      );

      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.status(200).json({
        source: {
          sessionId: sourceSessionId,
          workspaceId: resolved.entry.workspaceId,
          workspaceCwd: resolved.runtime.workspaceCwd,
          workspaceName:
            resolved.entry.displayName?.trim() ||
            path.basename(resolved.runtime.workspaceCwd),
          archiveState: resolvedArchiveState,
          ...(extraction.gitBranch ? { gitBranch: extraction.gitBranch } : {}),
          readOnly: true,
        },
        suggestedTitle: extraction.suggestedTitle,
        handoffPrompt: extraction.handoffPrompt,
        stats: extraction.stats,
        target: {
          matchedWorkspaceId: match.matchedWorkspaceId,
          recommendedWorkspaceId: match.recommendedWorkspaceId,
          matchReason: match.matchReason,
          defaultWorkspaceId: managedList.defaultWorkspaceId,
          workspaces: managedList.workspaces.map(
            ({ localPath: _omitPath, ...publicWs }) => publicWs,
          ),
        },
      });
    } catch (error) {
      sendForkError(res, error);
    }
  });

  app.post('/managed/local/fork-to-managed', async (req, res) => {
    try {
      ensureDualTrackEnabled();
      const body = requireJsonObjectBody(req);
      const idempotencyKey = extractRequestIdempotencyKey(req, body);

      const sourceSessionId = body['sourceSessionId'];
      if (!isValidForkSessionId(sourceSessionId)) {
        throw new ManagedLocalForkError(
          'invalid_session_id',
          400,
          'A valid `sourceSessionId` is required.',
        );
      }
      const archiveState = parseArchiveStateParam(body['sourceArchiveState']);

      const targetWorkspaceId = body['targetWorkspaceId'];
      if (
        typeof targetWorkspaceId !== 'string' ||
        !SAFE_WORKSPACE_ID_RE.test(targetWorkspaceId.trim())
      ) {
        throw new ManagedLocalForkError(
          'invalid_target_workspace',
          400,
          'A valid `targetWorkspaceId` is required.',
        );
      }
      const cleanTargetWorkspaceId = targetWorkspaceId.trim();
      const cwdRelative = parseCwdRelativeParam(body['targetCwdRelative']);

      const rawTitle = body['title'];
      if (typeof rawTitle !== 'string') {
        throw new ManagedLocalForkError(
          'invalid_title',
          400,
          'A non-empty `title` string is required.',
        );
      }
      const title = rawTitle.trim();
      if (
        title.length === 0 ||
        title.length > MAX_TITLE_CHARS ||
        CONTROL_CHAR_RE.test(title)
      ) {
        throw new ManagedLocalForkError(
          'invalid_title',
          400,
          `\`title\` must be 1-${MAX_TITLE_CHARS} characters without control characters.`,
        );
      }

      const rawDeliveryMode = body['deliveryMode'];
      let deliveryMode: ManagedForkDeliveryMode = 'draft';
      if (rawDeliveryMode !== undefined) {
        if (rawDeliveryMode !== 'draft' && rawDeliveryMode !== 'submit') {
          throw new ManagedLocalForkError(
            'invalid_delivery_mode',
            400,
            '`deliveryMode` must be `draft` or `submit`.',
          );
        }
        deliveryMode = rawDeliveryMode;
      }

      const resolved = await resolveTrustedSourceWorkspace(
        deps.workspaceRegistry,
        body['sourceWorkspace'],
        deps.isPrimaryWorkspaceTrusted,
      );

      let finalPrompt: string;
      let resolvedArchiveState: SessionArchiveState;
      if (body['handoffPrompt'] === undefined) {
        const extracted = await extractFromTrustedWorkspace({
          runtime: resolved.runtime,
          isCurrent: resolved.isCurrent,
          sessionId: sourceSessionId,
          archiveState,
        });
        finalPrompt = extracted.extraction.handoffPrompt;
        resolvedArchiveState = extracted.archiveState;
      } else {
        if (typeof body['handoffPrompt'] !== 'string') {
          throw new ManagedLocalForkError(
            'invalid_handoff_prompt',
            400,
            '`handoffPrompt` must be a string.',
          );
        }
        if (body['handoffPrompt'].includes('\u0000')) {
          throw new ManagedLocalForkError(
            'invalid_handoff_prompt',
            400,
            '`handoffPrompt` must not contain NUL bytes.',
          );
        }
        const cleaned = sanitizeHandoffControlChars(
          body['handoffPrompt'],
        ).trim();
        if (!cleaned) {
          throw new ManagedLocalForkError(
            'invalid_handoff_prompt',
            400,
            '`handoffPrompt` must not be empty.',
          );
        }
        if (jsonSerializedByteLength(cleaned) > MAX_FORK_HANDOFF_BYTES) {
          throw new ManagedLocalForkError(
            'handoff_too_large',
            413,
            `\`handoffPrompt\` exceeds the ${MAX_FORK_HANDOFF_BYTES}-byte serialized limit.`,
          );
        }
        resolvedArchiveState = await verifySourceSessionReadableOnly({
          runtime: resolved.runtime,
          isCurrent: resolved.isCurrent,
          sessionId: sourceSessionId,
          archiveState,
        });
        finalPrompt = cleaned;
      }

      const targetCheck = await callManagedUpstreamJson(
        java,
        deps.managedLocalWeb,
        {
          path: '/api/agent/web-shell/v1/workspaces/get',
          payload: { workspaceId: cleanTargetWorkspaceId },
        },
      );
      if (targetCheck.status === 404) {
        throw new ManagedLocalForkError(
          'target_workspace_not_found',
          404,
          `Target Managed workspace '${cleanTargetWorkspaceId}' was not found.`,
          targetCheck.status,
        );
      }
      if (targetCheck.status < 200 || targetCheck.status >= 300) {
        throw extractUpstreamError(
          targetCheck,
          'target_workspace_lookup_failed',
          'Failed to verify target Managed workspace.',
        );
      }
      const targetBody =
        targetCheck.body && typeof targetCheck.body === 'object'
          ? (targetCheck.body as Record<string, unknown>)
          : {};
      const parsedTarget =
        parseWorkspaceOption(targetBody['workspace']) ??
        parseWorkspaceOption(targetBody);
      if (
        !parsedTarget ||
        parsedTarget.state !== 'active' ||
        !parsedTarget.canCreateSession
      ) {
        throw new ManagedLocalForkError(
          'target_workspace_unavailable',
          409,
          'Target Managed workspace cannot currently accept new sessions.',
        );
      }

      const createPayload: Record<string, unknown> = {
        idempotencyKey,
        agentId: deps.managedLocalWeb.agentId,
        title,
        workspace: {
          workspaceId: cleanTargetWorkspaceId,
          cwdRelative,
        },
        ...(deliveryMode === 'submit'
          ? {
              input: [{ type: 'text', text: finalPrompt }],
            }
          : {}),
      };

      const createRes = await callManagedUpstreamJson(
        java,
        deps.managedLocalWeb,
        {
          path: '/api/agent/web-shell/v1/sessions/create',
          payload: createPayload,
          idempotencyKey,
        },
      );
      if (createRes.status < 200 || createRes.status >= 300) {
        throw extractUpstreamError(
          createRes,
          'managed_session_create_failed',
          'Managed service rejected session creation.',
        );
      }

      const admission =
        createRes.body && typeof createRes.body === 'object'
          ? (createRes.body as Record<string, unknown>)
          : {};
      const newSessionId = admission['sessionId'];
      if (typeof newSessionId !== 'string' || !newSessionId.trim()) {
        throw new ManagedLocalForkError(
          'managed_service_invalid_response',
          502,
          'Managed service did not return a session ID.',
          createRes.status,
        );
      }

      const replayed = admission['replayed'] === true;
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      if (replayed) {
        res.setHeader('x-qwen-idempotent-replay', 'true');
      }
      res.status(replayed ? 200 : 201).json({
        sessionId: newSessionId.trim(),
        workspaceId: cleanTargetWorkspaceId,
        cwdRelative,
        title,
        deliveryMode,
        handoffPrompt: finalPrompt,
        handoffBytes: Buffer.byteLength(finalPrompt, 'utf8'),
        handoffSerializedBytes: jsonSerializedByteLength(finalPrompt),
        replayed,
        ...(typeof admission['turnId'] === 'string'
          ? { turnId: admission['turnId'] }
          : {}),
        ...(typeof admission['operationId'] === 'string'
          ? { operationId: admission['operationId'] }
          : {}),
        ...(typeof admission['status'] === 'string'
          ? { status: admission['status'] }
          : {}),
        sourceSessionId,
        sourceArchiveState: resolvedArchiveState,
        sourceReadOnly: true,
      });
    } catch (error) {
      sendForkError(res, error);
    }
  });
}
