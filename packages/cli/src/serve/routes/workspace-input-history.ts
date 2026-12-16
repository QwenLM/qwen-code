/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  appendWorkspaceInputHistory,
  deleteWorkspaceInputHistoryEntry,
  isWorkspaceInputHistoryKind,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS,
  readWorkspaceInputHistory,
  setWorkspaceInputHistoryPinned,
  type WorkspaceInputHistoryKind,
} from '../workspace-input-history.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { matchesIfNoneMatch } from '../server/if-none-match.js';

export interface WorkspaceInputHistoryRouteDeps {
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  boundWorkspace: string;
  workspaceRegistry?: WorkspaceRegistry;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

function parseHistoryKindQuery(
  req: Request,
  res: Response,
): WorkspaceInputHistoryKind | null {
  const raw = req.query['kind'];
  if (raw === undefined) return 'prompt';
  if (typeof raw !== 'string' || !isWorkspaceInputHistoryKind(raw)) {
    res.status(400).json({
      error: '`kind` must be "prompt" or "shell"',
      code: 'invalid_input_history_kind',
    });
    return null;
  }
  return raw;
}

function parseHistoryLimitQuery(
  req: Request,
  res: Response,
): { ok: true; limit: number | undefined } | { ok: false } {
  const raw = req.query['limit'];
  if (raw === undefined) return { ok: true, limit: undefined };
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    res.status(400).json({
      error: `\`limit\` must be an integer between 1 and ${MAX_WORKSPACE_INPUT_HISTORY_ENTRIES}`,
      code: 'invalid_limit',
    });
    return { ok: false };
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1 || parsed > MAX_WORKSPACE_INPUT_HISTORY_ENTRIES) {
    res.status(400).json({
      error: `\`limit\` must be an integer between 1 and ${MAX_WORKSPACE_INPUT_HISTORY_ENTRIES}`,
      code: 'invalid_limit',
    });
    return { ok: false };
  }
  return { ok: true, limit: parsed };
}

function formatEtag(revision: string): string {
  return `"v1:${revision}"`;
}

function parseEntryField(
  body: Record<string, unknown>,
  res: Response,
): string | null {
  const rawEntry = body['entry'];
  if (typeof rawEntry !== 'string') {
    res.status(400).json({
      error: '`entry` must be a non-empty string',
      code: 'invalid_entry',
    });
    return null;
  }
  const trimmed = rawEntry.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS
  ) {
    res.status(400).json({
      error: `\`entry\` must be a non-empty string of at most ${MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS} characters`,
      code: 'invalid_entry',
    });
    return null;
  }
  return trimmed;
}

function parsePostPayload(
  body: Record<string, unknown>,
  res: Response,
): {
  kind: WorkspaceInputHistoryKind;
  entry: string;
  recordUsage: boolean;
} | null {
  const kind = body['kind'];
  if (!isWorkspaceInputHistoryKind(kind)) {
    res.status(400).json({
      error: '`kind` must be "prompt" or "shell"',
      code: 'invalid_input_history_kind',
    });
    return null;
  }
  const entry = parseEntryField(body, res);
  if (entry === null) return null;
  const rawRecordUsage = body['recordUsage'];
  if (rawRecordUsage !== undefined && typeof rawRecordUsage !== 'boolean') {
    res.status(400).json({
      error: '`recordUsage` must be a boolean',
      code: 'invalid_record_usage',
    });
    return null;
  }
  return { kind, entry, recordUsage: rawRecordUsage ?? true };
}

function parsePromptManagementKind(
  body: Record<string, unknown>,
  res: Response,
): boolean {
  const kind = body['kind'];
  if (!isWorkspaceInputHistoryKind(kind)) {
    res.status(400).json({
      error: '`kind` must be "prompt" or "shell"',
      code: 'invalid_input_history_kind',
    });
    return false;
  }
  if (kind !== 'prompt') {
    res.status(400).json({
      error: 'Only "prompt" input history supports pin and delete management',
      code: 'unsupported_input_history_kind',
    });
    return false;
  }
  return true;
}

function parsePatchPayload(
  body: Record<string, unknown>,
  res: Response,
): { entry: string; pinned: boolean } | null {
  if (!parsePromptManagementKind(body, res)) return null;
  const entry = parseEntryField(body, res);
  if (entry === null) return null;
  const pinned = body['pinned'];
  if (typeof pinned !== 'boolean') {
    res.status(400).json({
      error: '`pinned` must be a boolean',
      code: 'invalid_pinned',
    });
    return null;
  }
  return { entry, pinned };
}

function parseDeletePayload(
  body: Record<string, unknown>,
  res: Response,
): { entry: string } | null {
  if (!parsePromptManagementKind(body, res)) return null;
  const entry = parseEntryField(body, res);
  if (entry === null) return null;
  return { entry };
}

async function handleGetInputHistory(
  req: Request,
  res: Response,
  workspaceCwd: string,
  assertGenerationOpen: () => void,
  routeLabel: string,
): Promise<void> {
  const kind = parseHistoryKindQuery(req, res);
  if (kind === null) return;
  const limitQuery = parseHistoryLimitQuery(req, res);
  if (!limitQuery.ok) return;
  try {
    assertGenerationOpen();
    const snapshot = await readWorkspaceInputHistory(
      workspaceCwd,
      kind,
      limitQuery.limit,
      req.header('if-none-match') !== undefined,
    );
    assertGenerationOpen();
    const etag = formatEtag(snapshot.revision);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-store');
    if (matchesIfNoneMatch(req.header('if-none-match'), etag)) {
      res.status(304).end();
      return;
    }
    res.status(200).json(snapshot);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to load workspace input history',
      code: 'internal_error',
    });
  }
}

async function handlePostInputHistory(
  req: Request,
  res: Response,
  workspaceCwd: string,
  safeBody: (req: Request) => Record<string, unknown>,
  assertGenerationOpen: () => void,
  routeLabel: string,
): Promise<void> {
  const parsed = parsePostPayload(safeBody(req), res);
  if (parsed === null) return;
  try {
    assertGenerationOpen();
    const snapshot = await appendWorkspaceInputHistory(
      workspaceCwd,
      parsed.kind,
      parsed.entry,
      Date.now(),
      'client',
      parsed.recordUsage,
    );
    assertGenerationOpen();
    if (!snapshot) {
      res.status(400).json({
        error: `\`entry\` must be a non-empty string of at most ${MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS} characters`,
        code: 'invalid_entry',
      });
      return;
    }
    res.setHeader('ETag', formatEtag(snapshot.revision));
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(snapshot);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to save workspace input history',
      code: 'internal_error',
    });
  }
}

async function handlePatchInputHistory(
  req: Request,
  res: Response,
  workspaceCwd: string,
  safeBody: (req: Request) => Record<string, unknown>,
  assertGenerationOpen: () => void,
  routeLabel: string,
): Promise<void> {
  const parsed = parsePatchPayload(safeBody(req), res);
  if (parsed === null) return;
  try {
    assertGenerationOpen();
    const snapshot = await setWorkspaceInputHistoryPinned(
      workspaceCwd,
      parsed.entry,
      parsed.pinned,
    );
    assertGenerationOpen();
    if (!snapshot) {
      res.status(400).json({
        error: `\`entry\` must be a non-empty string of at most ${MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS} characters`,
        code: 'invalid_entry',
      });
      return;
    }
    res.setHeader('ETag', formatEtag(snapshot.revision));
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(snapshot);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to update workspace input history',
      code: 'internal_error',
    });
  }
}

async function handleDeleteInputHistory(
  req: Request,
  res: Response,
  workspaceCwd: string,
  safeBody: (req: Request) => Record<string, unknown>,
  assertGenerationOpen: () => void,
  routeLabel: string,
): Promise<void> {
  const parsed = parseDeletePayload(safeBody(req), res);
  if (parsed === null) return;
  try {
    assertGenerationOpen();
    const snapshot = await deleteWorkspaceInputHistoryEntry(
      workspaceCwd,
      parsed.entry,
    );
    assertGenerationOpen();
    if (!snapshot) {
      res.status(400).json({
        error: `\`entry\` must be a non-empty string of at most ${MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS} characters`,
        code: 'invalid_entry',
      });
      return;
    }
    res.setHeader('ETag', formatEtag(snapshot.revision));
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(snapshot);
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${routeLabel} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to delete workspace input history entry',
      code: 'internal_error',
    });
  }
}

export function registerWorkspaceInputHistoryRoutes(
  app: Application,
  deps: WorkspaceInputHistoryRouteDeps,
): void {
  const { mutate, safeBody, boundWorkspace } = deps;

  const runPrimary = async (
    res: Response,
    handler: (assertGenerationOpen: () => void) => Promise<void>,
  ): Promise<void> => {
    const fn = () => {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      return handler(assertGenerationOpen);
    };
    try {
      const primaryRuntime = deps.workspaceRegistry?.primary;
      if (primaryRuntime) {
        await runWithWorkspaceRuntimeStorage(primaryRuntime, fn);
      } else {
        await fn();
      }
    } catch (err) {
      if (!sendGenerationClosedError(res, err)) throw err;
    }
  };

  app.get('/workspace/input-history', async (req: Request, res: Response) => {
    await runPrimary(res, (assertGenerationOpen) =>
      handleGetInputHistory(
        req,
        res,
        boundWorkspace,
        assertGenerationOpen,
        'GET /workspace/input-history',
      ),
    );
  });

  app.post(
    '/workspace/input-history',
    mutate(),
    async (req: Request, res: Response) => {
      await runPrimary(res, (assertGenerationOpen) =>
        handlePostInputHistory(
          req,
          res,
          boundWorkspace,
          safeBody,
          assertGenerationOpen,
          'POST /workspace/input-history',
        ),
      );
    },
  );

  app.patch(
    '/workspace/input-history',
    mutate(),
    async (req: Request, res: Response) => {
      await runPrimary(res, (assertGenerationOpen) =>
        handlePatchInputHistory(
          req,
          res,
          boundWorkspace,
          safeBody,
          assertGenerationOpen,
          'PATCH /workspace/input-history',
        ),
      );
    },
  );

  app.delete(
    '/workspace/input-history',
    mutate(),
    async (req: Request, res: Response) => {
      await runPrimary(res, (assertGenerationOpen) =>
        handleDeleteInputHistory(
          req,
          res,
          boundWorkspace,
          safeBody,
          assertGenerationOpen,
          'DELETE /workspace/input-history',
        ),
      );
    },
  );

  if (deps.workspaceRegistry) {
    const workspaceRegistry = deps.workspaceRegistry;

    const runSelectedWorkspace = async (
      req: Request,
      res: Response,
      handler: (
        workspaceCwd: string,
        assertGenerationOpen: () => void,
      ) => Promise<void>,
    ): Promise<void> => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        workspaceRegistry,
        req,
        res,
      );
      if (!runtime) return;
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      const assertGenerationOpen = () => {
        runtime.generationGuard?.assertOpen();
      };
      await runWithWorkspaceRuntimeStorage(runtime, () =>
        handler(runtime.workspaceCwd, assertGenerationOpen),
      );
    };

    app.get(
      '/workspaces/:workspace/input-history',
      async (req: Request, res: Response) => {
        await runSelectedWorkspace(
          req,
          res,
          (workspaceCwd, assertGenerationOpen) =>
            handleGetInputHistory(
              req,
              res,
              workspaceCwd,
              assertGenerationOpen,
              'GET /workspaces/:workspace/input-history',
            ),
        );
      },
    );

    app.post(
      '/workspaces/:workspace/input-history',
      mutate(),
      async (req: Request, res: Response) => {
        await runSelectedWorkspace(
          req,
          res,
          (workspaceCwd, assertGenerationOpen) =>
            handlePostInputHistory(
              req,
              res,
              workspaceCwd,
              safeBody,
              assertGenerationOpen,
              'POST /workspaces/:workspace/input-history',
            ),
        );
      },
    );

    app.patch(
      '/workspaces/:workspace/input-history',
      mutate(),
      async (req: Request, res: Response) => {
        await runSelectedWorkspace(
          req,
          res,
          (workspaceCwd, assertGenerationOpen) =>
            handlePatchInputHistory(
              req,
              res,
              workspaceCwd,
              safeBody,
              assertGenerationOpen,
              'PATCH /workspaces/:workspace/input-history',
            ),
        );
      },
    );

    app.delete(
      '/workspaces/:workspace/input-history',
      mutate(),
      async (req: Request, res: Response) => {
        await runSelectedWorkspace(
          req,
          res,
          (workspaceCwd, assertGenerationOpen) =>
            handleDeleteInputHistory(
              req,
              res,
              workspaceCwd,
              safeBody,
              assertGenerationOpen,
              'DELETE /workspaces/:workspace/input-history',
            ),
        );
      },
    );
  }
}
