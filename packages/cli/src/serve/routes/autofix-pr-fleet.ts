/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import type {
  AutofixFleetAuditEntry,
  AutofixFleetAuditTriggerResponse,
  AutofixFleetCollisionGroupSummary,
} from '@qwen-code/sdk/daemon';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { AutofixPrFleetController } from '../server/autofix-concurrency-gate.js';
import { applyReadHeaders } from './workspace-file-read.js';

export interface AutofixPrFleetAuditSnapshot {
  auditing?: readonly AutofixFleetAuditEntry[];
  auditStates?: Readonly<Record<string, AutofixFleetAuditEntry>>;
  collisionGroups?: readonly AutofixFleetCollisionGroupSummary[];
}

export interface AutofixPrFleetWorkspaceSelector {
  workspaceId?: string;
  workspaceCwd?: string;
}

export interface AutofixPrFleetResolvedWorkspace {
  workspaceId: string;
  workspaceCwd: string;
  trusted: boolean;
  /** Generation/draining fence checked before dispatching the audit. */
  assertOpen?: () => void;
}

export type AutofixPrFleetWorkspaceErrorCode =
  | 'workspace_not_found'
  | 'workspace_untrusted'
  | 'workspace_draining'
  | 'workspace_ambiguous';

export type AutofixPrFleetWorkspaceResolution =
  | { ok: true; workspace: AutofixPrFleetResolvedWorkspace }
  | { ok: false; code: AutofixPrFleetWorkspaceErrorCode; error: string };

export interface AutofixPrFleetAuditTriggerInput {
  sessionId: string;
  prKey: string;
  workspaceId: string;
  workspaceCwd: string;
  force: boolean;
}

export type AutofixPrFleetAuditTriggerErrorCode =
  | AutofixPrFleetWorkspaceErrorCode
  | 'audit_disabled'
  | 'watch_not_found'
  | 'invalid_request'
  | 'conflict';

export type AutofixPrFleetAuditTriggerOutcome =
  | { ok: true; response: AutofixFleetAuditTriggerResponse }
  | { ok: false; code: AutofixPrFleetAuditTriggerErrorCode; error: string };

export interface AutofixPrFleetAuditRouteHooks {
  /** Optional additive Slice 7 audit snapshot appended to `GET /autofix-pr/fleet`. */
  getAuditSnapshot?: () => AutofixPrFleetAuditSnapshot | undefined;
  /**
   * Required alongside `triggerAudit`: resolves the caller-selected workspace
   * runtime explicitly without falling back to the primary runtime.
   */
  resolveWorkspace?: (
    selector: AutofixPrFleetWorkspaceSelector,
  ) =>
    | AutofixPrFleetWorkspaceResolution
    | Promise<AutofixPrFleetWorkspaceResolution>;
  /** Optional on-demand post-fix audit dispatcher for `POST /autofix-pr/fleet/audit`. */
  triggerAudit?: (
    input: AutofixPrFleetAuditTriggerInput,
  ) =>
    | AutofixPrFleetAuditTriggerOutcome
    | Promise<AutofixPrFleetAuditTriggerOutcome>;
}

export interface AutofixPrFleetRouteDeps extends AutofixPrFleetAuditRouteHooks {
  fleet: AutofixPrFleetController;
  /** Optional late-bound audit hooks supplier (avoids static import in fast-path root). */
  getAuditHooks?: () => AutofixPrFleetAuditRouteHooks | undefined;
}

const AUDIT_ERROR_STATUS: Record<AutofixPrFleetAuditTriggerErrorCode, number> =
  {
    invalid_request: 400,
    workspace_untrusted: 403,
    workspace_not_found: 404,
    watch_not_found: 404,
    workspace_ambiguous: 409,
    conflict: 409,
    audit_disabled: 501,
    workspace_draining: 503,
  };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isDrainingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (
    code === 'workspace_draining' ||
    code === 'daemon_draining' ||
    code === 'workspace_generation_closed'
  ) {
    return true;
  }
  return (err as { name?: unknown }).name === 'WorkspaceGenerationClosedError';
}

function cloneAuditSnapshot(snapshot: AutofixPrFleetAuditSnapshot): Partial<{
  auditing: AutofixFleetAuditEntry[];
  auditStates: Record<string, AutofixFleetAuditEntry>;
  collisionGroups: AutofixFleetCollisionGroupSummary[];
}> {
  const out: Partial<{
    auditing: AutofixFleetAuditEntry[];
    auditStates: Record<string, AutofixFleetAuditEntry>;
    collisionGroups: AutofixFleetCollisionGroupSummary[];
  }> = {};
  if (snapshot.auditing !== undefined) {
    out.auditing = snapshot.auditing.map((entry) => ({ ...entry }));
  }
  if (snapshot.auditStates !== undefined) {
    const clonedStates: Record<string, AutofixFleetAuditEntry> =
      Object.create(null);
    for (const [key, entry] of Object.entries(snapshot.auditStates)) {
      clonedStates[key] = { ...entry };
    }
    out.auditStates = clonedStates;
  }
  if (snapshot.collisionGroups !== undefined) {
    out.collisionGroups = snapshot.collisionGroups.map((group) => ({
      ...group,
      prKeys: [...group.prKeys],
      sharedFiles: [...group.sharedFiles],
    }));
  }
  return out;
}

/**
 * Registers daemon autofix PR fleet inspection and control routes
 * (aligned with Web Shell Slices 4 and 7):
 *
 * - `GET /autofix-pr/fleet`        (ownership: process-global, read tier)
 * - `POST /autofix-pr/fleet/pause` (ownership: process-global, mutation tier)
 * - `POST /autofix-pr/fleet/resume`(ownership: process-global, mutation tier)
 * - `POST /autofix-pr/fleet/audit` (ownership: selected-runtime, mutation tier)
 */
export function registerAutofixPrFleetRoutes(
  app: Application,
  deps: AutofixPrFleetRouteDeps,
): void {
  const resolveHooks = (): AutofixPrFleetAuditRouteHooks =>
    deps.getAuditHooks?.() ?? deps;

  app.get('/autofix-pr/fleet', (_req, res) => {
    applyReadHeaders(res);
    const base = deps.fleet.getSnapshot();
    const auditExtra = resolveHooks().getAuditSnapshot?.();
    if (!auditExtra) {
      res.status(200).json(base);
      return;
    }
    res.status(200).json({ ...base, ...cloneAuditSnapshot(auditExtra) });
  });

  app.post('/autofix-pr/fleet/pause', (_req, res) => {
    applyReadHeaders(res);
    res.status(200).json(deps.fleet.pause());
  });

  app.post('/autofix-pr/fleet/resume', (_req, res) => {
    applyReadHeaders(res);
    res.status(200).json(deps.fleet.resume());
  });

  app.post('/autofix-pr/fleet/audit', async (req, res) => {
    applyReadHeaders(res);
    const hooks = resolveHooks();
    if (!hooks.triggerAudit) {
      res.status(501).json({
        code: 'audit_disabled',
        error: 'Post-fix audit is not enabled on this daemon',
      });
      return;
    }

    if (!isPlainRecord(req.body)) {
      res.status(400).json({
        code: 'invalid_request',
        error: 'Request body must be a JSON object',
      });
      return;
    }

    const sessionId = readTrimmedString(req.body['sessionId']);
    if (!sessionId) {
      res.status(400).json({
        code: 'invalid_request',
        error: 'sessionId must be a non-empty string',
      });
      return;
    }

    const prKey = readTrimmedString(req.body['prKey']);
    if (!prKey) {
      res.status(400).json({
        code: 'invalid_request',
        error: 'prKey must be a non-empty string',
      });
      return;
    }

    const rawWorkspaceId = req.body['workspaceId'];
    let workspaceId: string | undefined;
    if (rawWorkspaceId !== undefined) {
      const parsed = readTrimmedString(rawWorkspaceId);
      if (!parsed) {
        res.status(400).json({
          code: 'invalid_request',
          error: 'workspaceId must be a non-empty string when provided',
        });
        return;
      }
      workspaceId = parsed;
    }

    const rawWorkspaceCwd = req.body['workspaceCwd'];
    let workspaceCwd: string | undefined;
    if (rawWorkspaceCwd !== undefined) {
      const parsed = readTrimmedString(rawWorkspaceCwd);
      if (!parsed) {
        res.status(400).json({
          code: 'invalid_request',
          error: 'workspaceCwd must be a non-empty string when provided',
        });
        return;
      }
      workspaceCwd = parsed;
    }

    if (!workspaceId && !workspaceCwd) {
      res.status(400).json({
        code: 'invalid_request',
        error: 'Either workspaceId or workspaceCwd is required',
      });
      return;
    }

    const rawForce = req.body['force'];
    if (rawForce !== undefined && typeof rawForce !== 'boolean') {
      res.status(400).json({
        code: 'invalid_request',
        error: 'force must be a boolean when provided',
      });
      return;
    }
    const force = rawForce === true;

    if (!hooks.resolveWorkspace) {
      res.status(501).json({
        code: 'audit_disabled',
        error: 'Workspace resolution is not configured for post-fix audit',
      });
      return;
    }

    try {
      const resolved = await hooks.resolveWorkspace({
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceCwd ? { workspaceCwd } : {}),
      });
      if (!resolved.ok) {
        res.status(AUDIT_ERROR_STATUS[resolved.code]).json({
          code: resolved.code,
          error: resolved.error,
        });
        return;
      }

      const targetId = readTrimmedString(resolved.workspace.workspaceId);
      const targetCwd = readTrimmedString(resolved.workspace.workspaceCwd);
      if (!targetId || !targetCwd) {
        res.status(404).json({
          code: 'workspace_not_found',
          error: 'Target workspace could not be resolved',
        });
        return;
      }

      if (resolved.workspace.trusted !== true) {
        res.status(403).json({
          code: 'workspace_untrusted',
          error: 'Target workspace is not trusted',
        });
        return;
      }

      if (resolved.workspace.assertOpen) {
        try {
          resolved.workspace.assertOpen();
        } catch (err) {
          if (isDrainingError(err)) {
            res.status(503).json({
              code: 'workspace_draining',
              error: 'Target workspace is draining or closed',
            });
            return;
          }
          throw err;
        }
      }

      const outcome = await hooks.triggerAudit({
        sessionId,
        prKey,
        workspaceId: targetId,
        workspaceCwd: targetCwd,
        force,
      });

      if (!outcome.ok) {
        res.status(AUDIT_ERROR_STATUS[outcome.code]).json({
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      const status =
        outcome.response.status === 'started' ||
        outcome.response.status === 'queued'
          ? 202
          : 200;
      res.status(status).json(outcome.response);
    } catch (err) {
      writeStderrLine(
        `qwen serve: POST /autofix-pr/fleet/audit error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      if (isDrainingError(err)) {
        res.status(503).json({
          code: 'workspace_draining',
          error: 'Target workspace is draining or closed',
        });
        return;
      }
      res.status(500).json({
        code: 'internal_error',
        error: 'Failed to trigger post-fix audit',
      });
    }
  });
}
