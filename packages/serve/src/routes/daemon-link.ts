/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  isSessionReasoningEffort,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { MAX_SUB_SESSION_PROMPT_CHARS } from '@qwen-code/qwen-code-core/subSessionConstants';
import type { CreateSubSessionInfo } from '@qwen-code/acp-bridge/bridgeOptions';
import { isSessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { parseCallerSuppliedSessionId } from '../support/config/session-id.js';
import {
  SubSessionLaunchRefusal,
  type OutgoingSubSessionStatus,
  type SubSessionTargetWorkspace,
  type SubSessionWorkspaceResolution,
} from '../create-sub-session.js';
import {
  SubSessionPrepareError,
  subSessionPrepareErrorStatus,
} from '../sub-session-prepare.js';
import type {
  DaemonLinkGrant,
  createDaemonLinkGrantAuthenticator,
} from '../daemon-link-grants.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import type { RateLimiterInstance } from '../rate-limit.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

export const DAEMON_LINK_PROTOCOL_VERSION = 1;

/** Open launch streams one grant may hold across all workspaces. */
export const MAX_LAUNCH_STREAMS_PER_GRANT = 16;

const KEEPALIVE_MS = 15_000;

export interface DaemonLinkWorkspaces {
  resolve(selector: string): SubSessionWorkspaceResolution;
  listTargets(): SubSessionTargetWorkspace[];
}

export interface DaemonLinkRouteDeps {
  authenticator: ReturnType<typeof createDaemonLinkGrantAuthenticator>;
  workspaces: DaemonLinkWorkspaces;
  workspaceRegistry: Pick<WorkspaceRegistry, 'getByWorkspaceId'>;
  rateLimiter?: Pick<RateLimiterInstance, 'checkRate'>;
  sseAdmissionCaps?: SseAdmissionCaps;
  isDaemonDraining?: () => boolean;
  keepaliveMs?: number;
}

const REFUSAL_STATUS = {
  not_ready: 503,
  draining: 503,
  workspace_not_found: 404,
  workspace_untrusted: 403,
} as const;

type MappedLaunchRefusalCode = Exclude<
  SubSessionLaunchRefusal['code'],
  'disk_space_critical'
>;

const LAUNCH_REFUSAL_STATUS: Record<MappedLaunchRefusalCode, number> = {
  session_not_found: 404,
  too_many: 429,
  parent_not_persisted: 503,
  approval_mode_incompatible: 400,
  unauthorized: 401,
  model_policy_rejected: 400,
};

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= max &&
  !CONTROL_CHARS.test(value);

const LAUNCH_FIELDS: Record<
  string,
  { required: boolean; valid: (value: unknown) => boolean }
> = {
  protocolVersion: {
    required: true,
    valid: (v) => v === DAEMON_LINK_PROTOCOL_VERSION,
  },
  workspaceId: { required: true, valid: (v) => text(v, 256) },
  workspaceCwd: { required: true, valid: (v) => text(v, 4096) },
  workspaceGeneration: { required: true, valid: (v) => text(v, 256) },
  prompt: {
    required: true,
    valid: (v) =>
      typeof v === 'string' &&
      v.trim().length > 0 &&
      v.length <= MAX_SUB_SESSION_PROMPT_CHARS,
  },
  completion: {
    required: true,
    valid: (v) => v === 'sent' || v === 'first-turn',
  },
  approvalMode: {
    required: true,
    valid: (v) => APPROVAL_MODES.includes(v as ApprovalMode),
  },
  // It becomes part of the child's parent marker, so no separators.
  callerSessionId: {
    required: true,
    valid: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v),
  },
  callerWorkspaceCwd: { required: true, valid: (v) => text(v, 4096) },
  callerTitle: { required: false, valid: (v) => text(v, 200) },
  sessionId: {
    required: false,
    valid: (v) => parseCallerSuppliedSessionId(v).kind === 'valid',
  },
  name: { required: false, valid: (v) => text(v, 200) },
  model: { required: false, valid: (v) => text(v, 256) },
  reasoningEffort: {
    required: false,
    valid: isSessionReasoningEffort,
  },
  callerReasoningEffort: {
    required: false,
    valid: isSessionReasoningEffort,
  },
};

interface LaunchRequest {
  workspaceId: string;
  workspaceCwd: string;
  workspaceGeneration: string;
  prompt: string;
  completion: 'sent' | 'first-turn';
  approvalMode: ApprovalMode;
  callerSessionId: string;
  callerWorkspaceCwd: string;
  callerTitle?: string;
  sessionId?: string;
  name?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort | 'default' | 'none';
  callerReasoningEffort?: ReasoningEffort | 'default' | 'none';
}

const refuse = (
  res: Response,
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
) => {
  res.status(status).json({ error, code, ...extra });
};

export function daemonLinkAuth(
  deps: Pick<DaemonLinkRouteDeps, 'authenticator' | 'rateLimiter'>,
  limit: string,
): RequestHandler {
  const sourceOf = (req: Request) =>
    req.ip || req.socket.remoteAddress || 'unknown';
  const limited = (req: Request, res: Response, key: string) => {
    if (!deps.rateLimiter || deps.rateLimiter.checkRate(key, 'mutation')) {
      return false;
    }
    refuse(res, 429, 'rate_limit_exceeded', 'Rate limit exceeded');
    return true;
  };
  const bearer = (req: Request) => {
    const header = req.headers.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice('Bearer '.length).trim()
      : '';
  };

  // Runs before the body is parsed, so a wrong secret gets nothing read on
  // its behalf. Failures are throttled per source, so guessing stays bounded.
  const json = express.json({ limit });
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const secret = bearer(req);
    void Promise.resolve(
      secret ? deps.authenticator.authenticate(secret) : undefined,
    ).then((grant) => {
      if (!grant) {
        if (limited(req, res, `daemon-link:auth-failure:${sourceOf(req)}`)) {
          return;
        }
        refuse(
          res,
          401,
          'unauthorized',
          'A valid daemon link grant is required.',
        );
        return;
      }
      if (limited(req, res, `daemon-link:${grant.id}`)) return;
      res.locals['daemonLinkGrant'] = grant;
      json(req, res, (error?: unknown) => {
        if (error) {
          refuse(res, 400, 'invalid_request', 'Invalid JSON request body.');
          return;
        }
        next();
      });
    }, next);
  };
}

/**
 * Routes another daemon calls to start sub-sessions here. They sit before the
 * bearer gate and accept only a link grant: the daemon's own token is not
 * one. Every route is selected-runtime scoped and never falls back to the
 * primary runtime.
 */
export function registerDaemonLinkRoutes(
  app: Application,
  deps: DaemonLinkRouteDeps,
): void {
  const keepaliveMs = deps.keepaliveMs ?? KEEPALIVE_MS;
  const openStreams = new Map<string, number>();

  /** Whether the grant reaches a workspace; a grant without a list reaches all. */
  const reaches = (
    grant: DaemonLinkGrant,
    workspace: SubSessionTargetWorkspace,
  ) =>
    grant.workspaces === undefined ||
    grant.workspaces.includes(workspace.workspaceId) ||
    grant.workspaces.includes(workspace.workspaceCwd);

  const objectBody = (req: Request) => {
    const body: unknown = req.body;
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  };

  const refusedVersion = (
    res: Response,
    input: Record<string, unknown> | undefined,
  ) => {
    if (
      input !== undefined &&
      typeof input['protocolVersion'] === 'number' &&
      input['protocolVersion'] !== DAEMON_LINK_PROTOCOL_VERSION
    ) {
      refuse(
        res,
        400,
        'unsupported_protocol_version',
        `This daemon speaks daemon link protocol version ${DAEMON_LINK_PROTOCOL_VERSION}.`,
        { supportedProtocolVersions: [DAEMON_LINK_PROTOCOL_VERSION] },
      );
      return true;
    }
    return false;
  };

  /**
   * The workspace this grant may use, or undefined once a refusal is sent.
   * A grant limited to some workspaces learns nothing about the others, not
   * even whether they exist.
   */
  const admit = (res: Response, grant: DaemonLinkGrant, selector: string) => {
    const usable = deps.workspaces
      .listTargets()
      .filter((target) => reaches(grant, target));
    if (deps.isDaemonDraining?.()) {
      refuse(res, 503, 'draining', 'This daemon is shutting down.');
      return undefined;
    }
    const resolution = deps.workspaces.resolve(selector);
    const inScope =
      grant.workspaces === undefined ||
      (resolution.kind === 'found'
        ? reaches(grant, resolution)
        : grant.workspaces.includes(selector));
    if (!inScope) {
      refuse(
        res,
        403,
        'workspace_not_allowed',
        `This grant does not reach "${selector}".`,
        { workspaces: usable },
      );
      return undefined;
    }
    if (resolution.kind === 'refused') {
      const messages = {
        not_ready: 'The workspace is not ready yet. Try again shortly.',
        draining: 'The workspace is shutting down.',
        workspace_not_found: `No registered workspace matches "${selector}".`,
        workspace_untrusted: `The workspace "${selector}" is not trusted.`,
      };
      refuse(
        res,
        REFUSAL_STATUS[resolution.code],
        resolution.code,
        messages[resolution.code],
        { workspaces: usable },
      );
      return undefined;
    }
    // A consensus bridge fixes its voters when an approval is issued, so a
    // person opening the child later could not vote on it.
    if (
      deps.workspaceRegistry.getByWorkspaceId(resolution.workspaceId)?.bridge
        .permissionPolicy === 'consensus'
    ) {
      refuse(
        res,
        409,
        'consensus_unsupported',
        'The workspace uses consensus approvals, which sub-sessions from another daemon do not support.',
      );
      return undefined;
    }
    return resolution;
  };

  app.post(
    '/daemon-link/sub-sessions/resolve',
    daemonLinkAuth(deps, '16kb'),
    (req: Request, res: Response) => {
      const grant = res.locals['daemonLinkGrant'] as DaemonLinkGrant;
      const input = objectBody(req);
      if (refusedVersion(res, input)) return;
      const selector = input?.['workspace'];
      if (
        input === undefined ||
        input['protocolVersion'] !== DAEMON_LINK_PROTOCOL_VERSION ||
        typeof selector !== 'string' ||
        selector.trim().length === 0 ||
        Object.keys(input).some(
          (key) => key !== 'protocolVersion' && key !== 'workspace',
        )
      ) {
        refuse(
          res,
          400,
          'invalid_resolve_request',
          'Send {"protocolVersion": 1, "workspace": "<path or id>"}.',
        );
        return;
      }
      const resolution = admit(res, grant, selector);
      if (!resolution) return;
      res.json({
        protocolVersion: DAEMON_LINK_PROTOCOL_VERSION,
        supportsSessionFollowUp: true,
        supportsCallerReasoningEffort: true,
        supportsRequestedReasoningEffort: true,
        workspaceId: resolution.workspaceId,
        workspaceCwd: resolution.workspaceCwd,
        workspaceGeneration: resolution.workspaceGeneration,
      });
    },
  );

  app.post(
    '/daemon-link/sub-sessions',
    daemonLinkAuth(deps, '1mb'),
    (req: Request, res: Response) => {
      const grant = res.locals['daemonLinkGrant'] as DaemonLinkGrant;
      const input = objectBody(req);
      if (refusedVersion(res, input)) return;
      const invalid =
        input === undefined
          ? 'the body is not an object'
          : (Object.keys(input).find(
              (key) => !Object.hasOwn(LAUNCH_FIELDS, key),
            ) ??
            Object.entries(LAUNCH_FIELDS).find(([key, field]) =>
              input[key] === undefined
                ? field.required
                : !field.valid(input[key]),
            )?.[0]);
      if (invalid !== undefined) {
        refuse(
          res,
          400,
          'invalid_launch_request',
          input === undefined
            ? 'The launch request must be a JSON object.'
            : `The launch request field "${invalid}" is missing, invalid or not allowed.`,
        );
        return;
      }
      const launch = input as unknown as LaunchRequest;
      if (
        launch.sessionId !== undefined &&
        (launch.model || launch.name || launch.reasoningEffort)
      ) {
        refuse(
          res,
          400,
          'invalid_launch_request',
          'A follow-up cannot set a model, name or reasoningEffort.',
        );
        return;
      }
      const target = admit(res, grant, launch.workspaceId);
      if (!target) return;
      // The path is compared, never used: the launcher runs in the
      // workspace B resolved.
      if (
        target.workspaceGeneration !== launch.workspaceGeneration ||
        target.workspaceCwd !== launch.workspaceCwd
      ) {
        refuse(
          res,
          409,
          'workspace_changed',
          'The workspace changed since it was resolved. Ask for approval again.',
        );
        return;
      }
      const open = openStreams.get(grant.id) ?? 0;
      if (open >= MAX_LAUNCH_STREAMS_PER_GRANT) {
        refuse(
          res,
          429,
          'too_many',
          `This grant already has ${MAX_LAUNCH_STREAMS_PER_GRANT} launches open; wait for one to finish.`,
        );
        return;
      }
      if (
        !checkSseAdmission({
          surface: 'daemonLink',
          req,
          res,
          caps: deps.sseAdmissionCaps,
        })
      ) {
        return;
      }
      openStreams.set(grant.id, open + 1);
      countSseStream('daemonLink', req, res);

      let accepted = false;
      let dispatched = false;
      let ended = false;
      let streamClosed = false;
      let resultWritten = launch.completion === 'sent';
      let sentDone = launch.completion === 'first-turn';
      let settledStatus:
        | Exclude<OutgoingSubSessionStatus, 'running'>
        | undefined;
      let settledLostContact = false;
      let keepalive: ReturnType<typeof setInterval> | undefined;
      let releasedStream = false;
      const releaseStream = () => {
        if (releasedStream) return;
        releasedStream = true;
        const count = openStreams.get(grant.id) ?? 1;
        if (count <= 1) openStreams.delete(grant.id);
        else openStreams.set(grant.id, count - 1);
      };
      const end = () => {
        if (ended) return;
        ended = true;
        clearInterval(keepalive);
        releaseStream();
        if (!res.writableEnded) res.end();
      };
      // Closing the stream never cancels the turn: A may stop listening while
      // a person here is still answering its approval.
      res.once('close', () => {
        streamClosed = true;
        clearInterval(keepalive);
        releaseStream();
      });
      const write = (event: string, data: unknown) => {
        if (!accepted || ended || streamClosed) return;
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          end();
        }
      };
      const fail = (code: string, message: string, mayHaveStarted: boolean) => {
        write('error', { code, message, mayHaveStarted });
        end();
      };
      const grantIsCurrent = () => {
        const live = deps.authenticator.currentGrant(grant);
        return live !== undefined && reaches(live, target);
      };
      const revokeStream = (mayHaveStarted: boolean) => {
        fail('revoked', 'The daemon link grant was revoked.', mayHaveStarted);
      };
      const streamIsAuthorized = () => {
        if (!accepted || ended || streamClosed) return false;
        if (grantIsCurrent()) return true;
        revokeStream(true);
        return false;
      };
      const emit = (event: string, data: unknown) => {
        if (streamIsAuthorized()) write(event, data);
      };
      const finishIfDone = () => {
        if (!accepted || !resultWritten || !sentDone || !settledStatus) return;
        emit('settled', {
          status: settledStatus,
          ...(settledLostContact ? { lostContact: true } : {}),
        });
        end();
      };
      const caller = {
        approvalMode: launch.approvalMode,
        resolveParentReasoningEffort: async () => launch.callerReasoningEffort,
        assertCurrent() {
          if (streamClosed) {
            throw new Error('The launch stream closed before dispatch.');
          }
          if (!grantIsCurrent()) {
            throw new SubSessionLaunchRefusal(
              'unauthorized',
              'A valid daemon link grant for this workspace is required.',
            );
          }
          target.assertCurrent();
        },
        async deliverCompletion(notification: unknown) {
          emit('completion', { notification });
        },
        releaseCompletionSlot() {
          sentDone = true;
          settledStatus ??= 'failed';
          finishIfDone();
        },
        report: {
          signal: new AbortController().signal,
          reserve: () => () => {},
          reserveFirstTurn: () => () => {},
          dispatched() {
            if (launch.completion !== 'first-turn') return;
            dispatched = true;
            if (accepted) emit('dispatched', {});
          },
          started(task: { id: string; sessionId: string }) {
            accepted = true;
            res.status(200);
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Connection', 'keep-alive');
            res.flushHeaders();
            emit('accepted', {
              sessionId: task.sessionId,
              ...(launch.sessionId !== undefined ? { taskId: task.id } : {}),
              workspaceId: target.workspaceId,
              workspaceCwd: target.workspaceCwd,
              workspaceGeneration: target.workspaceGeneration,
            });
            if (dispatched) emit('dispatched', {});
            if (ended || streamClosed) return;
            keepalive = setInterval(() => {
              if (!streamIsAuthorized()) return;
              if (deps.isDaemonDraining?.()) {
                fail('draining', 'This daemon is shutting down.', true);
                return;
              }
              try {
                res.write(': keepalive\n\n');
              } catch {
                end();
              }
            }, keepaliveMs);
            keepalive.unref();
          },
          waiting(waitingForInput: boolean) {
            emit('waiting', { waitingForInput });
          },
          settled(
            status: Exclude<OutgoingSubSessionStatus, 'running'>,
            _result?: string,
            lostContact?: boolean,
          ) {
            settledStatus = status;
            if (lostContact) settledLostContact = true;
            finishIfDone();
          },
        },
        source: {
          type: 'source' as const,
          sessionId: launch.callerSessionId,
          workspaceCwd: launch.callerWorkspaceCwd,
          title: launch.callerTitle
            ? `${grant.label} · ${launch.callerTitle}`
            : grant.label,
          // The immediate sender is a remote daemon, never a local person:
          // `byPerson` privileges must not cross the link, so a claim to be a
          // person is refused above and the origin stays agent.
          origin: 'agent' as const,
        },
        link: { capKey: `daemon-link:${grant.id}` },
      };
      const info: CreateSubSessionInfo = {
        prompt: launch.prompt,
        completion: launch.completion,
        callerSessionId: `daemon-link:${grant.id}:${launch.callerSessionId}`,
        ...(launch.sessionId !== undefined
          ? { sessionId: launch.sessionId }
          : {}),
        ...(launch.name ? { name: launch.name } : {}),
        ...(launch.model ? { model: launch.model } : {}),
        ...(launch.reasoningEffort
          ? { reasoningEffort: launch.reasoningEffort }
          : {}),
      };
      target.launcher.launchForRemoteCaller(info, caller).then(
        (result) => {
          if (launch.completion === 'first-turn') {
            emit('first_turn', {
              result: result.result ?? '',
              stopReason: result.stopReason ?? 'end_turn',
            });
            resultWritten = true;
            finishIfDone();
          }
        },
        (error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          if (accepted) {
            if (
              error instanceof SubSessionLaunchRefusal &&
              error.code === 'unauthorized'
            ) {
              revokeStream(false);
            } else if (streamIsAuthorized()) {
              fail('launch_failed', message, true);
            }
            return;
          }
          releaseStream();
          if (error instanceof SubSessionLaunchRefusal) {
            const status =
              error.code === 'disk_space_critical'
                ? 500
                : LAUNCH_REFUSAL_STATUS[error.code];
            refuse(res, status, error.code, message);
          } else if (error instanceof SubSessionPrepareError) {
            refuse(
              res,
              subSessionPrepareErrorStatus(error.code),
              error.code,
              message,
            );
          } else if (isSessionStartupConfigError(error)) {
            refuse(res, 400, error.code, error.message);
          } else {
            refuse(res, 500, 'launch_failed', message);
          }
        },
      );
    },
  );
}
