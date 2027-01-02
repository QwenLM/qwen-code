/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Application, Request, Response } from 'express';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  FsError,
  MAX_READ_BYTES,
  MAX_TEXT_CURSOR_CHARS,
  canonicalizeBoundWorkspaceCached,
  canonicalizeWorkspace,
  isFsError,
  type ResolvedPath,
  type WorkspaceFileSystem,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import {
  getWorkspaceRouteContext,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  setWorkspaceRouteContext,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { resolveFileScope } from './workspace-file-scope.js';
import { readEffectiveWorkspaceDirectories } from './workspace-directories.js';

/**
 * Hard cap on entries returned from `GET /list`. The boundary probes
 * with `MAX_LIST_ENTRIES + 1` and stops collecting once it knows the
 * response is truncated, avoiding full materialization of very large
 * directories. 2000 is generous for legitimate listings while staying
 * well under the 10MB request limit when each entry serializes to ~80
 * bytes.
 *
 * Ties into the response's `truncated: true` flag so SDK consumers
 * can ask the daemon to paginate (PR 19 emits the flag; pagination
 * itself is a future PR — this PR's job is to advertise the
 * truncation so the SDK doesn't quietly assume the full set).
 */
export const MAX_LIST_ENTRIES = 2000;

/**
 * Hard cap for `GET /file?limit=` line-window reads. Kept separate
 * from `MAX_LIST_ENTRIES` so directory listing pagination changes do
 * not accidentally alter file line slicing semantics.
 */
export const MAX_FILE_LINE_LIMIT = 2000;

/** Default byte window for `GET /file/bytes` when `maxBytes` is omitted. */
export const DEFAULT_FILE_BYTES_MAX_BYTES = 64 * 1024;

/**
 * Default cap when the caller omits `?maxResults` on `GET /glob`.
 * Mirrors the orchestrator's default behavior (no cap) clipped to a
 * concrete number so route consumers see consistent ceilings without
 * needing to know the orchestrator's defaults.
 */
export const DEFAULT_GLOB_MAX_RESULTS = 5000;

/**
 * Hard upper bound for caller-supplied `?maxResults` on `GET /glob`.
 * Anything above this rejects with `parse_error` rather than
 * silently capping; a caller asking for 1M results almost
 * certainly meant to stream.
 */
export const MAX_GLOB_MAX_RESULTS = 50_000;

/**
 * Privacy + correctness headers shared by every read route. The
 * `no-store` directive blocks intermediaries (browser caches,
 * forwarding proxies in development) from snapshotting workspace
 * file contents — even on a localhost daemon, a misconfigured CDN
 * or a developer browser extension that mirrors XHR responses to
 * disk would otherwise persist source contents past the request
 * lifetime. `nosniff` blocks MIME-sniffing fallbacks that would let
 * a UTF-8 source file render as HTML in a browser that loaded it
 * directly. Both are harmless on the SDK / curl path and
 * mandatory for any browser-adjacent client.
 */
export function applyReadHeaders(res: Response): void {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
}

/**
 * Common error envelope. Mirrors `sendBridgeError` in
 * `serve/server.ts` so SDK consumers see one shape across daemon
 * routes. `FsError` carries its own `status` from
 * `DEFAULT_STATUS_BY_KIND` (`fs/errors.ts`), so the route doesn't
 * re-derive it — that keeps the kind→status mapping authoritative
 * in a single place. Non-`FsError` paths log to stderr and 500;
 * the route's own try-catch should already have wrapped expected
 * boundary errors via `wrapAsFsError`.
 */
export function sendFsError(res: Response, err: unknown, route: string): void {
  applyReadHeaders(res);
  if (sendGenerationClosedError(res, err)) return;
  if (isFsError(err)) {
    const fs: FsError = err;
    res.status(fs.status).json({
      errorKind: fs.kind,
      error: fs.message,
      hint: fs.hint,
      status: fs.status,
    });
    return;
  }
  writeStderrLine(
    `qwen serve: ${route} unexpected error: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
  res.status(500).json({
    errorKind: 'internal_error',
    error: err instanceof Error ? err.message : String(err),
    status: 500,
  });
}

/**
 * Parse a positive-integer query value within `[min, max]`. Returns:
 *   - `undefined` when the param is absent (caller defaults).
 *   - `null` when the param is malformed/out-of-range — the route
 *     short-circuits with a 400 + `parse_error` envelope.
 *   - the parsed integer otherwise.
 *
 * Strict on `^\d+$` so `''`, `'abc'`, `'1.5'`, `'-3'` all reject —
 * the daemon's other range parsers (`parseMaxQueuedQuery`) use the
 * same regex shape, keeping query-validation behavior consistent.
 */
function parseIntInRange(
  raw: unknown,
  min: number,
  max: number,
): number | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

/** Treat `'1'` and `'true'` as true; everything else (including absence) as false. */
function parseBoolFlag(raw: unknown): boolean {
  return raw === '1' || raw === 'true';
}

/**
 * Extract a required string query param. Returns the value or sends
 * a 400 envelope and returns `null`. Empty strings count as absent
 * — the daemon doesn't accept `?path=` as "the workspace root";
 * callers asking for the root pass `?path=.` explicitly.
 */
function requireStringQuery(
  res: Response,
  raw: unknown,
  name: string,
  route: string,
): string | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `${name} query parameter is required`,
      status: 400,
    });
    writeStderrLine(
      `qwen serve: ${route} rejected request missing required ?${name}`,
    );
    return null;
  }
  return raw;
}

/**
 * Pull `WorkspaceFileSystemFactory` off `app.locals` (set by
 * `createServeApp`). Returns `null` and sends a 500 envelope when
 * the factory is missing — that means `createServeApp` was bypassed
 * by a custom embed without injecting `deps.fsFactory`, which is a
 * deployment misconfiguration the route can't recover from.
 */
function routeName(req: Request, legacyRoute: string): string {
  const context = getWorkspaceRouteContext(req);
  if (!context) return legacyRoute;
  return `${context.routePrefix}${legacyRoute.slice('GET '.length)}`;
}

/**
 * Extra roots admitted for one read request, so `workspaceRelative`
 * can tell a configured-directory path from a true escape. Keyed by
 * request; entries die with it.
 */
const extraRootsByRequest = new WeakMap<Request, readonly string[]>();

function hintMayEscapePrimary(hint: string, primary: string): boolean {
  if (!path.isAbsolute(hint)) return hint.split(/[\\/]/).includes('..');
  return isOutsideWorkspaceRelative(path.relative(primary, hint));
}

interface FsFactorySelection {
  factory: WorkspaceFileSystemFactory;
  /**
   * Lazily widen to the configured extra directories. Set only when
   * the request spelling stays inside the primary root, so ordinary
   * reads never pay a settings read; a `symlink_escape` from the base
   * factory (a symlinked spelling whose canonical target sits in an
   * extra directory) retries through the widened factory instead of
   * letting the spelling decide admission.
   */
  widenOnSymlinkEscape?: () => WorkspaceFileSystemFactory | null;
}

interface WideningSource {
  base: WorkspaceFileSystemFactory;
  workspaceCwd: string;
  environment: Readonly<NodeJS.ProcessEnv>;
  widen: (extra: string[]) => WorkspaceFileSystemFactory | undefined;
}

/**
 * Build the widening closure for one request, or `null` when this
 * workspace may not widen: untrusted, SSH, a worktree file scope
 * (whose isolation stays intact), or a factory without the optional
 * widening method. Capability is checked before any settings read.
 * Write routes never come through here and stay primary-only.
 */
function makeWidening(
  req: Request,
  source: WideningSource & { eligible: boolean },
): (() => WorkspaceFileSystemFactory | null) | null {
  if (!source.eligible) return null;
  let attempted = false;
  let widened: WorkspaceFileSystemFactory | null = null;
  return () => {
    if (attempted) return widened;
    attempted = true;
    let extra: string[];
    try {
      extra = readEffectiveWorkspaceDirectories(
        source.workspaceCwd,
        source.environment,
        true,
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: could not read extra workspace directories for ${source.workspaceCwd}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
    if (extra.length === 0) return null;
    const candidate = source.widen(extra);
    if (!candidate || candidate === source.base) return null;
    // Store the roots in the canonical form the factory admits, so
    // `workspaceRelative` compares canonical against canonical even
    // when a configured spelling differs by symlink, case, or
    // Windows long-path prefix. A root that cannot canonicalize was
    // skipped by the factory merge; keeping its spelling can only
    // fail the relative check, never admit.
    extraRootsByRequest.set(
      req,
      extra.map((root) => {
        try {
          return canonicalizeWorkspace(root);
        } catch {
          return root;
        }
      }),
    );
    widened = candidate;
    return widened;
  };
}

function selectFsFactory(
  hint: string | undefined,
  base: WorkspaceFileSystemFactory,
  primaryCwd: string,
  widening: (() => WorkspaceFileSystemFactory | null) | null,
  // Glob patterns can reach an extra directory through a symlink
  // under any syntax, so a glob selection offers widening even when
  // no `cwd` hint was spelled; `widenGlob` decides when to take it.
  offerWideningWithoutHint = false,
): FsFactorySelection {
  if (hint && widening && hintMayEscapePrimary(hint, primaryCwd)) {
    const widened = widening();
    if (widened && widened !== base) return { factory: widened };
    return { factory: base };
  }
  return {
    factory: base,
    ...((hint || offerWideningWithoutHint) && widening
      ? { widenOnSymlinkEscape: widening }
      : {}),
  };
}

function getFsFactory(
  req: Request,
  res: Response,
  hint?: string,
  offerWideningWithoutHint = false,
): FsFactorySelection | null {
  const context = getWorkspaceRouteContext(req);
  if (context) {
    const base =
      context.fileScope?.factory ?? context.runtime.routeFileSystemFactory;
    const { runtime } = context;
    // Read routes also serve the workspace's configured extra
    // directories (merged `context.includeDirectories`), matching
    // agent tools. Only for a trusted, non-SSH workspace, and never
    // inside a worktree file scope.
    let scopeEligible = true;
    if (context.fileScope) {
      try {
        scopeEligible =
          context.fileScope.cwd ===
          canonicalizeBoundWorkspaceCached(runtime.workspaceCwd);
      } catch {
        scopeEligible = false;
      }
    }
    const widening = makeWidening(req, {
      base,
      workspaceCwd: runtime.workspaceCwd,
      environment: runtime.env.effectiveEnv ?? {},
      eligible:
        runtime.trusted &&
        !runtime.routeFileSystemFactory.sshWorkspace &&
        scopeEligible &&
        (context.fileScope
          ? typeof runtime.routeFileSystemFactory.forFileScope === 'function'
          : typeof runtime.routeFileSystemFactory.forAdditionalRoots ===
            'function'),
      widen: (extra) =>
        context.fileScope
          ? runtime.routeFileSystemFactory.forFileScope?.(
              context.fileScope.cwd,
              extra,
            )
          : runtime.routeFileSystemFactory.forAdditionalRoots?.(extra),
    });
    return selectFsFactory(
      hint,
      base,
      runtime.workspaceCwd,
      widening,
      offerWideningWithoutHint,
    );
  }
  const locals = req.app.locals as {
    fsFactory?: WorkspaceFileSystemFactory;
    boundWorkspace?: string;
    workspaceRegistry?: WorkspaceRegistry;
  };
  const factory = locals.fsFactory;
  if (!factory) {
    applyReadHeaders(res);
    res.status(500).json({
      errorKind: 'internal_error',
      error: 'workspace filesystem factory is not configured',
      status: 500,
    });
    return null;
  }
  // Legacy routes serve the primary workspace, so they widen against
  // the primary runtime's trust and environment (Web Shell's primary
  // preview actions use these routes). A custom embed without a
  // workspace registry has no trust/environment source and stays
  // primary-only rather than guessing from the daemon process.
  const primaryEntry = locals.workspaceRegistry?.primaryEntry;
  const runtime =
    primaryEntry?.state === 'active'
      ? primaryEntry.current?.runtime
      : undefined;
  if (!runtime) return { factory };
  const widening = makeWidening(req, {
    base: factory,
    workspaceCwd: runtime.workspaceCwd,
    environment: runtime.env.effectiveEnv ?? {},
    eligible:
      runtime.trusted &&
      !factory.sshWorkspace &&
      !runtime.routeFileSystemFactory.sshWorkspace &&
      typeof factory.forAdditionalRoots === 'function',
    widen: (extra) => factory.forAdditionalRoots?.(extra),
  });
  return selectFsFactory(
    hint,
    factory,
    runtime.workspaceCwd,
    widening,
    offerWideningWithoutHint,
  );
}

/**
 * Resolve a read path, retrying once through the widened factory when
 * the base factory rejects a symlinked spelling with
 * `symlink_escape`. The probe and the retry run unaudited so a read
 * the retry serves records no `fs.denied`; a final denial re-runs the
 * deciding attempt audited, so it records exactly one, with the final
 * error kind. A retry that fails only with `path_outside_workspace`
 * (the scoped factory's strict shape rejecting a relative symlinked
 * spelling) keeps the original `symlink_escape` as that final kind.
 */
async function resolveReadPath(
  selection: FsFactorySelection,
  clientId: string | undefined,
  route: string,
  input: string,
  intent: Parameters<WorkspaceFileSystem['resolve']>[1],
): Promise<{ fs: WorkspaceFileSystem; resolved: ResolvedPath }> {
  const fs = selection.factory.forRequest({
    originatorClientId: clientId,
    route,
  });
  if (!selection.widenOnSymlinkEscape) {
    return { fs, resolved: await fs.resolve(input, intent) };
  }
  try {
    return { fs, resolved: await fs.resolve(input, intent, { audit: false }) };
  } catch (err) {
    if (!isFsError(err) || err.kind !== 'symlink_escape') {
      return { fs, resolved: await fs.resolve(input, intent) };
    }
    const widened = selection.widenOnSymlinkEscape();
    if (!widened || widened === selection.factory) {
      return { fs, resolved: await fs.resolve(input, intent) };
    }
    const widenedFs = widened.forRequest({
      originatorClientId: clientId,
      route,
    });
    try {
      return {
        fs: widenedFs,
        resolved: await widenedFs.resolve(input, intent, { audit: false }),
      };
    } catch (retryErr) {
      if (isFsError(retryErr) && retryErr.kind === 'path_outside_workspace') {
        return { fs, resolved: await fs.resolve(input, intent) };
      }
      return {
        fs: widenedFs,
        resolved: await widenedFs.resolve(input, intent),
      };
    }
  }
}

/**
 * Patterns `fs.glob` rejects before walking (`..` segments, absolute
 * or Windows-device prefixes). Mirrored only so those keep reaching
 * the canonical parse error without first paying a settings read;
 * admission of a walkable pattern never depends on its syntax.
 */
function globPatternRejectedUpFront(pattern: string): boolean {
  return (
    pattern.split(/[\\/]/).some((segment) => segment === '..') ||
    path.isAbsolute(pattern) ||
    /^[A-Za-z]:[\\/]/.test(pattern) ||
    pattern.startsWith('\\\\') ||
    pattern.startsWith('//')
  );
}

/**
 * Widen a glob to the configured extra directories whenever the
 * workspace may widen. A pattern can reach an extra directory through
 * a symlink anywhere in its syntax (`notes-link/*.md`,
 * `{notes-link,api}/*.md`), with or without an explicit `cwd` naming
 * the primary root, so no spelling of the pattern may gate widening;
 * `fs.glob`'s per-hit containment check is the admission decision.
 * The walk stays pinned to the resolved `cwd`, or to the primary
 * root when `cwd` is omitted — a widened factory with no `cwd` would
 * also search the extra roots, changing what a `cwd`-less pattern
 * means. When widening is unavailable the base selection stands, so
 * `fs.glob` itself produces the canonical result and audit record.
 */
async function widenGlob(
  selection: FsFactorySelection,
  clientId: string | undefined,
  route: string,
  pattern: string,
  cwd: { fs: WorkspaceFileSystem; resolved: ResolvedPath } | undefined,
): Promise<{ fs: WorkspaceFileSystem; cwd?: ResolvedPath }> {
  const base = cwd ?? {
    fs: selection.factory.forRequest({
      originatorClientId: clientId,
      route,
    }),
    resolved: undefined,
  };
  if (!selection.widenOnSymlinkEscape || globPatternRejectedUpFront(pattern)) {
    return { fs: base.fs, cwd: base.resolved };
  }
  const widened = selection.widenOnSymlinkEscape();
  if (!widened || widened === selection.factory) {
    return { fs: base.fs, cwd: base.resolved };
  }
  const widenedFs = widened.forRequest({
    originatorClientId: clientId,
    route,
  });
  if (base.resolved) return { fs: widenedFs, cwd: base.resolved };
  try {
    return {
      fs: widenedFs,
      cwd: await widenedFs.resolve('.', 'list', { audit: false }),
    };
  } catch {
    return { fs: base.fs, cwd: undefined };
  }
}

interface RegisterDeps {
  /**
   * Pulls the daemon-stamped client identity off the request. Re-used
   * from `serve/server.ts` so the X-Qwen-Client-Id validation lives
   * in one place; PR 19 routes thread the trusted id into the audit
   * context. Returning `null` means the helper already sent a 400
   * — the route must short-circuit.
   */
  parseClientId: (req: Request, res: Response) => string | undefined | null;
}

async function handleGetFile(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /file');
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const selection = getFsFactory(req, res, queryPath);
  if (!selection) return;
  const maxBytes = parseIntInRange(req.query['maxBytes'], 1, 256 * 1024);
  if (maxBytes === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: '`maxBytes` must be a positive integer in [1, 262144]',
      status: 400,
    });
    return;
  }
  const line = parseIntInRange(req.query['line'], 1, Number.MAX_SAFE_INTEGER);
  if (line === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: '`line` must be a positive integer',
      status: 400,
    });
    return;
  }
  const limit = parseIntInRange(req.query['limit'], 1, MAX_FILE_LINE_LIMIT);
  if (limit === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`limit\` must be a positive integer in [1, ${MAX_FILE_LINE_LIMIT}]`,
      status: 400,
    });
    return;
  }
  const rawCursor = req.query['cursor'];
  if (
    rawCursor !== undefined &&
    (typeof rawCursor !== 'string' ||
      rawCursor.length === 0 ||
      rawCursor.length > MAX_TEXT_CURSOR_CHARS)
  ) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`cursor\` must be a non-empty string of at most ${MAX_TEXT_CURSOR_CHARS} characters`,
      status: 400,
    });
    return;
  }
  const cursor = rawCursor as string | undefined;
  try {
    const { fs, resolved } = await resolveReadPath(
      selection,
      clientId ?? undefined,
      ROUTE,
      queryPath,
      'read',
    );
    const out = await fs.readText(resolved, {
      maxBytes,
      line,
      limit,
      cursor,
    });
    const returnedBytes = Buffer.byteLength(out.content, 'utf-8');
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'file',
      path: workspaceRelative(req, resolved),
      content: out.content,
      encoding: out.meta.encoding ?? 'utf-8',
      bom: out.meta.bom === true,
      lineEnding: out.meta.lineEnding,
      sizeBytes: out.meta.sizeBytes ?? returnedBytes,
      returnedBytes,
      truncated: out.meta.truncated === true,
      hash: out.meta.hash,
      matchedIgnore: out.meta.matchedIgnore ?? null,
      originalLineCount: out.meta.originalLineCount ?? null,
      nextCursor: out.meta.nextCursor ?? null,
      hasMore: out.meta.hasMore === true,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

async function handleGetFileBytes(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /file/bytes');
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const selection = getFsFactory(req, res, queryPath);
  if (!selection) return;
  const offset = parseIntInRange(
    req.query['offset'],
    0,
    Number.MAX_SAFE_INTEGER,
  );
  if (offset === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: '`offset` must be a non-negative safe integer',
      status: 400,
    });
    return;
  }
  const maxBytes = parseIntInRange(req.query['maxBytes'], 1, MAX_READ_BYTES);
  if (maxBytes === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`maxBytes\` must be a positive integer in [1, ${MAX_READ_BYTES}]`,
      status: 400,
    });
    return;
  }
  try {
    const { fs, resolved } = await resolveReadPath(
      selection,
      clientId ?? undefined,
      ROUTE,
      queryPath,
      'read',
    );
    const out = await fs.readBytesWindow(resolved, {
      offset: offset ?? 0,
      maxBytes: maxBytes ?? DEFAULT_FILE_BYTES_MAX_BYTES,
    });
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'file_bytes',
      path: workspaceRelative(req, resolved),
      offset: out.offset,
      sizeBytes: out.sizeBytes,
      returnedBytes: out.returnedBytes,
      truncated: out.truncated,
      contentBase64: out.buffer.toString('base64'),
      ...(out.hash ? { hash: out.hash } : {}),
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

async function handleGetStat(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /stat');
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const selection = getFsFactory(req, res, queryPath);
  if (!selection) return;
  try {
    const { fs, resolved } = await resolveReadPath(
      selection,
      clientId ?? undefined,
      ROUTE,
      queryPath,
      'stat',
    );
    const st = await fs.stat(resolved);
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'stat',
      path: workspaceRelative(req, resolved),
      type: st.kind,
      sizeBytes: st.sizeBytes,
      modifiedMs: st.modifiedMs,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

async function handleGetList(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /list');
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const selection = getFsFactory(req, res, queryPath);
  if (!selection) return;
  const includeIgnored = parseBoolFlag(req.query['includeIgnored']);
  try {
    const { fs, resolved } = await resolveReadPath(
      selection,
      clientId ?? undefined,
      ROUTE,
      queryPath,
      'list',
    );
    const entries = await fs.list(resolved, {
      includeIgnored,
      maxEntries: MAX_LIST_ENTRIES + 1,
    });
    let truncated = false;
    let returned = entries;
    if (returned.length > MAX_LIST_ENTRIES) {
      returned = returned.slice(0, MAX_LIST_ENTRIES);
      truncated = true;
    }
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'list',
      path: workspaceRelative(req, resolved),
      entries: returned,
      truncated,
      matchedIgnore: null,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

async function handleGetGlob(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /glob');
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const pattern = requireStringQuery(
    res,
    req.query['pattern'],
    'pattern',
    ROUTE,
  );
  if (pattern === null) return;
  const includeIgnored = parseBoolFlag(req.query['includeIgnored']);
  const maxResults = parseIntInRange(
    req.query['maxResults'],
    1,
    MAX_GLOB_MAX_RESULTS,
  );
  if (maxResults === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`maxResults\` must be a positive integer in [1, ${MAX_GLOB_MAX_RESULTS}]`,
      status: 400,
    });
    return;
  }
  const cwdRaw = req.query['cwd'];
  const cwdString =
    typeof cwdRaw === 'string' && cwdRaw.length > 0 ? cwdRaw : undefined;
  const selection = getFsFactory(req, res, cwdString, true);
  if (!selection) return;
  const start = performance.now();
  try {
    // Resolve `cwd` with `intent: 'list'` rather than `'glob'`. The
    // request-level `pattern` query and the directory-level `cwd`
    // are independent inputs; tagging the cwd resolve as a "glob
    // intent" caused `recordAndWrap` (which auto-derives
    // `data.pattern` from `intent === 'glob'`) to record the cwd
    // string as the glob pattern on resolution failure — corrupting
    // audit data for cases like `?cwd=../outside&pattern=*.ts`.
    // `'list'` is the right semantic shape (cwd is a directory we
    // intend to walk) and the trust + path-resolution behavior is
    // identical (both are read-shaped intents under `policy.ts`).
    const cwdSelection = cwdString
      ? await resolveReadPath(
          selection,
          clientId ?? undefined,
          ROUTE,
          cwdString,
          'list',
        )
      : undefined;
    const { fs, cwd: cwdResolved } = await widenGlob(
      selection,
      clientId ?? undefined,
      ROUTE,
      pattern,
      cwdSelection,
    );
    // Probe with `cap + 1` so `truncated` reflects whether the
    // boundary actually had more results to give. Inferring
    // truncation purely from `length === cap` false-positives when
    // the workspace happens to contain exactly `cap` matches.
    const cap = maxResults ?? DEFAULT_GLOB_MAX_RESULTS;
    const probe = await fs.glob(pattern, {
      cwd: cwdResolved,
      includeIgnored,
      maxResults: cap + 1,
    });
    const truncated = probe.truncated === true || probe.length > cap;
    const trimmed = truncated ? probe.slice(0, cap) : probe;
    // Use the shared `workspaceRelative` helper so a root match
    // (e.g. `pattern=.` resolving to the workspace itself) renders
    // as `'.'` rather than the empty string `path.relative` returns
    // — keeps the response shape consistent with `/file`, `/list`,
    // `/stat`.
    const relMatches = trimmed.map((m) => workspaceRelative(req, m as string));
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'glob',
      pattern,
      cwd: cwdString ?? '',
      matches: relMatches,
      count: relMatches.length,
      truncated,
      durationMs: Math.round(performance.now() - start),
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

/**
 * Compute the workspace-relative form of a `ResolvedPath` for the
 * response payload. Missing `boundWorkspace` means the app was
 * misconfigured. Paths inside a configured extra directory return
 * their absolute canonical form instead (see below); no other
 * absolute filesystem path reaches clients.
 *
 * Always emits POSIX-style separators so SDK consumers see the same
 * shape regardless of the daemon's platform — `path.relative` on
 * Windows yields backslashes, which would otherwise leak into
 * `/file`, `/stat`, `/list`, and `/glob` response paths.
 */
export function workspaceRelative(req: Request, resolved: string): string {
  const context = getWorkspaceRouteContext(req);
  context?.fileScope?.assertCurrent(resolved);
  const boundWorkspace =
    context?.fileScope?.cwd ??
    context?.runtime.workspaceCwd ??
    (req.app.locals as { boundWorkspace?: string }).boundWorkspace;
  if (!boundWorkspace) {
    throw new Error('bound workspace is not configured');
  }
  let rel = path.relative(boundWorkspace, resolved);
  if (isOutsideWorkspaceRelative(rel)) {
    try {
      rel = path.relative(
        canonicalizeBoundWorkspaceCached(boundWorkspace),
        resolved,
      );
    } catch {
      throw new FsError(
        'path_outside_workspace',
        'path resolved outside workspace',
      );
    }
  }
  if (isOutsideWorkspaceRelative(rel)) {
    // A path inside a configured extra directory has no primary-
    // relative spelling a client could derive, so return the absolute
    // canonical path (the directories route already exposes these
    // roots). Anything else outside stays rejected.
    const extra = extraRootsByRequest.get(req) ?? [];
    const inExtra = extra.some((root) => {
      const extraRel = path.relative(root, resolved);
      return !isOutsideWorkspaceRelative(extraRel);
    });
    if (!inExtra) {
      throw new FsError(
        'path_outside_workspace',
        'path resolved outside workspace',
      );
    }
    return path.sep === '/' ? resolved : resolved.split(path.sep).join('/');
  }
  if (rel === '') return '.';
  return path.sep === '/' ? rel : rel.split(path.sep).join('/');
}

function isOutsideWorkspaceRelative(rel: string): boolean {
  return (
    rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  );
}

export function registerWorkspaceFileReadRoutes(
  app: Application,
  deps: RegisterDeps,
): void {
  app.get('/file', (req, res) => handleGetFile(req, res, deps));
  app.get('/file/bytes', (req, res) => handleGetFileBytes(req, res, deps));
  app.get('/stat', (req, res) => handleGetStat(req, res, deps));
  app.get('/list', (req, res) => handleGetList(req, res, deps));
  app.get('/glob', (req, res) => handleGetGlob(req, res, deps));
}

export function registerWorkspaceQualifiedFileReadRoutes(
  app: Application,
  deps: RegisterDeps & { workspaceRegistry: WorkspaceRegistry },
): void {
  const resolve = (req: Request, res: Response): boolean => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return false;
    setWorkspaceRouteContext(req, {
      runtime,
      routePrefix: 'GET /workspaces/:workspace',
    });
    return true;
  };
  for (const [suffix, handle] of [
    ['/file', handleGetFile],
    ['/file/bytes', handleGetFileBytes],
    ['/list', handleGetList],
    ['/stat', handleGetStat],
  ] as const) {
    app.get(`/workspaces/:workspace/files${suffix}`, async (req, res) => {
      if (await resolveFileScope(req, res, deps.workspaceRegistry)) {
        await handle(req, res, deps);
      }
    });
  }
  app.get('/workspaces/:workspace/file', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetFile(req, res, deps);
  });
  app.get('/workspaces/:workspace/file/bytes', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetFileBytes(req, res, deps);
  });
  app.get('/workspaces/:workspace/stat', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetStat(req, res, deps);
  });
  app.get('/workspaces/:workspace/list', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetList(req, res, deps);
  });
  app.get('/workspaces/:workspace/glob', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetGlob(req, res, deps);
  });
}
