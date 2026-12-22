/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import {
  channelEventScopeDir,
  CHANNEL_EVENT_MAX_READ,
  CHANNEL_EVENT_TYPES,
  readChannelEvents,
  sanitizeLogText,
} from '@qwen-code/channel-base';
import type {
  ChannelEventQuery,
  ChannelEventType,
} from '@qwen-code/channel-base';
import { supportedChannelCatalog } from '@qwen-code/serve/support/commands/channel/channel-registry.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { channelLinkMetaForEvents } from '../channel-link-meta.js';
import type {
  ChannelPairingApprovalSubject,
  ChannelManagementService,
  ChannelStartupRequest,
  ChannelUpsertRequest,
  RevisionRequest,
} from '../channel-management-service.js';
import { assertValidChannelSecretUpdates } from '../channel-settings-store.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendConversationRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

const MAX_ERROR_LENGTH = 512;
const MAX_INSTANCE_NAME_BYTES = 255;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

interface RegisterWorkspaceChannelManagementRoutesDeps {
  primaryRuntime: WorkspaceRuntime;
  workspaceRegistry: WorkspaceRegistry;
  resolveService: (
    runtime: WorkspaceRuntime,
  ) =>
    | ChannelManagementService
    | undefined
    | Promise<ChannelManagementService | undefined>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
    runtime: WorkspaceRuntime,
  ) => string | undefined | null;
  /**
   * The daemon's boot-time environment snapshot. Parent-process runtimes
   * without an overlay resolve settings variables against it; reading the
   * live process environment here would couple a read-only route to shared
   * mutable state.
   */
  daemonEnv: Readonly<NodeJS.ProcessEnv>;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

type RuntimeResolver = (req: Request, res: Response) => WorkspaceRuntime | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWellFormed(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

function isPortableInstanceName(
  name: string,
  allowReservedAll = false,
): boolean {
  if (allowReservedAll && name.trim() === 'all') return true;
  const baseName = name.split('.', 1)[0]!.trimEnd();
  return (
    isWellFormed(name) &&
    name.trim().length > 0 &&
    name !== '.' &&
    name !== '..' &&
    name.trim() !== 'all' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !/[:*?"<>|\p{Cc}]/u.test(name) &&
    !name.endsWith('.') &&
    !name.endsWith(' ') &&
    !WINDOWS_DEVICE_NAME.test(baseName) &&
    Buffer.byteLength(name, 'utf8') <= MAX_INSTANCE_NAME_BYTES
  );
}

function parseInstanceName(
  req: Request,
  res: Response,
  allowReservedAll = false,
): string | undefined {
  const name = req.params['name'] ?? '';
  if (!isPortableInstanceName(name, allowReservedAll)) {
    res.status(400).json({
      error: `Channel instance names must be portable path components, differ from the reserved name "all", and be at most ${MAX_INSTANCE_NAME_BYTES} UTF-8 bytes.`,
      code: 'invalid_channel_instance_name',
    });
    return undefined;
  }
  return name;
}

function parseRevision(
  body: Record<string, unknown>,
  res: Response,
): RevisionRequest | undefined {
  const expectedRevision = body['expectedRevision'];
  if (typeof expectedRevision !== 'string' || expectedRevision.length === 0) {
    res.status(400).json({
      error: '`expectedRevision` must be a non-empty string.',
      code: 'invalid_channel_management_request',
    });
    return undefined;
  }
  return { expectedRevision };
}

function parseUpsert(
  body: Record<string, unknown>,
  res: Response,
): ChannelUpsertRequest | undefined {
  const revision = parseRevision(body, res);
  if (!revision) return undefined;
  const config = body['config'];
  if (
    !isRecord(config) ||
    typeof config['type'] !== 'string' ||
    config['type'].length === 0
  ) {
    res.status(400).json({
      error: '`config` must contain a non-empty Channel type.',
      code: 'invalid_channel_management_request',
    });
    return undefined;
  }
  const secrets = body['secrets'];
  if (secrets !== undefined) {
    try {
      assertValidChannelSecretUpdates(secrets);
    } catch {
      res.status(400).json({
        error: 'Secret updates are invalid.',
        code: 'channel_settings_invalid_secret',
      });
      return undefined;
    }
  }
  return {
    ...revision,
    config: config as Record<string, unknown> & { type: string },
    ...(secrets === undefined ? {} : { secrets }),
  };
}

function parseStartup(
  body: Record<string, unknown>,
  res: Response,
): ChannelStartupRequest | undefined {
  const revision = parseRevision(body, res);
  if (!revision) return undefined;
  if (typeof body['enabled'] !== 'boolean') {
    res.status(400).json({
      error: '`enabled` must be a boolean.',
      code: 'invalid_channel_management_request',
    });
    return undefined;
  }
  return { ...revision, enabled: body['enabled'] };
}

function parsePairingCode(
  body: Record<string, unknown>,
  res: Response,
): string | undefined {
  const code = body['code'];
  if (typeof code !== 'string' || !/^[A-HJ-NP-Z2-9]{8}$/iu.test(code.trim())) {
    res.status(400).json({
      error: '`code` must be an 8-character pairing code.',
      code: 'invalid_channel_pairing_code',
    });
    return undefined;
  }
  return code.trim().toUpperCase();
}

function parsePairingApprovalSubject(
  body: Record<string, unknown>,
  res: Response,
): ChannelPairingApprovalSubject | undefined {
  const senderId = body['senderId'];
  const groupId = body['groupId'];
  if (senderId !== undefined && groupId !== undefined) {
    res.status(400).json({
      error: 'Provide exactly one of `senderId` or `groupId`.',
      code: 'invalid_channel_pairing_subject',
    });
    return undefined;
  }
  if (senderId !== undefined) {
    if (typeof senderId === 'string' && senderId.length > 0) {
      return { type: 'user', id: senderId };
    }
    res.status(400).json({
      error: '`senderId` must be a non-empty string.',
      code: 'invalid_channel_pairing_sender_id',
    });
    return undefined;
  }
  if (groupId !== undefined) {
    if (typeof groupId === 'string' && groupId.length > 0) {
      return { type: 'group', id: groupId };
    }
    res.status(400).json({
      error: '`groupId` must be a non-empty string.',
      code: 'invalid_channel_pairing_group_id',
    });
    return undefined;
  }
  res.status(400).json({
    error: 'Provide exactly one of `senderId` or `groupId`.',
    code: 'invalid_channel_pairing_subject',
  });
  return undefined;
}

function sendInvalidEventsQuery(res: Response, detail: string): undefined {
  res.status(400).json({
    error: detail,
    code: 'invalid_channel_management_request',
  });
  return undefined;
}

/**
 * Parses the read-only event journal query. `type` and `channel` accept a
 * comma-separated list so a client can ask for a pre-filtered slice without
 * loading the whole tail.
 */
function parseEventsQuery(
  req: Request,
  res: Response,
): Omit<ChannelEventQuery, 'scopeDirs'> | undefined {
  const rawLimit = req.query['limit'];
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    const parsed =
      typeof rawLimit === 'string' && /^\d+$/.test(rawLimit)
        ? Number(rawLimit)
        : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < 1) {
      return sendInvalidEventsQuery(res, '`limit` must be a positive integer.');
    }
    limit = Math.min(parsed, CHANNEL_EVENT_MAX_READ);
  }

  const rawTypes = req.query['type'];
  let types: ChannelEventType[] | undefined;
  if (rawTypes !== undefined) {
    if (typeof rawTypes !== 'string') {
      return sendInvalidEventsQuery(
        res,
        '`type` must be a comma-separated list of event types.',
      );
    }
    const values = rawTypes.split(',').map((value) => value.trim());
    if (values.some((value) => value.length === 0)) {
      return sendInvalidEventsQuery(
        res,
        '`type` must be a comma-separated list of event types.',
      );
    }
    if (
      values.some(
        (value) => !CHANNEL_EVENT_TYPES.includes(value as ChannelEventType),
      )
    ) {
      return sendInvalidEventsQuery(
        res,
        `\`type\` accepts only: ${CHANNEL_EVENT_TYPES.join(', ')}.`,
      );
    }
    types = values as ChannelEventType[];
  }

  // Repeat `channel` for each instance, like `type`: a Channel name is a
  // portable path component and may legally contain a comma, which a joined
  // list could not represent.
  const rawChannel = req.query['channel'];
  let channels: string[] | undefined;
  if (rawChannel !== undefined) {
    const values = Array.isArray(rawChannel) ? rawChannel : [rawChannel];
    if (values.some((value) => typeof value !== 'string')) {
      return sendInvalidEventsQuery(
        res,
        '`channel` must repeat one Channel name per parameter.',
      );
    }
    const names = (values as string[]).filter((value) => value.length > 0);
    if (names.length > 0) channels = names;
  }

  const rawSince = req.query['since'];
  let since: number | undefined;
  if (rawSince !== undefined) {
    const parsed = typeof rawSince === 'string' ? Date.parse(rawSince) : NaN;
    if (!Number.isFinite(parsed)) {
      return sendInvalidEventsQuery(
        res,
        '`since` must be an ISO 8601 timestamp.',
      );
    }
    since = parsed;
  }

  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(types ? { types } : {}),
    ...(channels ? { channels } : {}),
    ...(since !== undefined ? { since } : {}),
  };
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  try {
    const code = Reflect.get(error, 'code');
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

const ERROR_STATUS = new Map<string, number>([
  ['invalid_channel_instance_name', 400],
  ['channel_settings_invalid_name', 400],
  ['channel_settings_invalid_config', 400],
  ['channel_settings_invalid_secret', 400],
  ['channel_settings_unmanageable', 400],
  ['channel_workspace_mismatch', 400],
  ['ambiguous_channel_workspace', 400],
  ['untrusted_workspace', 403],
  ['channel_instance_not_found', 404],
  ['channel_pairing_request_not_found', 404],
  ['channel_pairing_approval_not_found', 404],
  ['channel_pairing_not_enabled', 409],
  ['channel_settings_conflict', 409],
  ['channel_runtime_owner_mismatch', 409],
  ['channel_worker_not_enabled', 409],
  ['channel_service_conflict', 409],
  ['channel_control_workspace_limit_reached', 409],
  ['channel_worker_start_failed', 502],
  ['channel_worker_stop_failed', 500],
  ['daemon_draining', 503],
  ['channel_worker_unavailable', 503],
  ['channel_qr_login_channel_missing', 404],
  ['channel_qr_login_unsupported', 400],
  ['channel_qr_login_not_found', 404],
  ['channel_qr_login_limit_reached', 409],
]);

function sendManagementError(res: Response, error: unknown): void {
  const code = errorCode(error);
  const status = code ? ERROR_STATUS.get(code) : undefined;
  if (code && status !== undefined) {
    const raw = error instanceof Error ? error.message : String(error);
    res.status(status).json({
      error: sanitizeLogText(redactLogCredentials(raw), MAX_ERROR_LENGTH),
      code,
    });
    return;
  }
  res.status(500).json({
    error: 'Channel management operation failed.',
    code: 'channel_management_failed',
  });
}

function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

async function resolveTarget(
  req: Request,
  res: Response,
  resolveRuntime: RuntimeResolver,
  resolveService: RegisterWorkspaceChannelManagementRoutesDeps['resolveService'],
  activity: ConversationRuntimeActivityGate | undefined,
): Promise<
  | {
      runtime: WorkspaceRuntime;
      service: ChannelManagementService;
      run: <T>(operation: () => Promise<T>) => Promise<T>;
    }
  | undefined
> {
  const runtime = resolveRuntime(req, res);
  if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
  if (runtime.provenance === 'live-conversation' && req.method !== 'GET') {
    res.status(400).json({
      error:
        'Channel configuration and lifecycle operations are unavailable in the Conversations workspace.',
      code: 'live_channel_management_reserved',
    });
    return;
  }
  if (runtime.provenance === 'live-conversation' && !activity) {
    sendConversationRuntimeUnavailable(res);
    return;
  }
  try {
    const run = <T>(operation: () => Promise<T>): Promise<T> =>
      runtime.provenance === 'live-conversation'
        ? activity!.run(operation)
        : operation();
    const service = await run(async () => resolveService(runtime));
    if (!service) {
      res.status(503).json({
        error: 'Channel management is unavailable.',
        code: 'channel_management_unavailable',
      });
      return;
    }
    return { runtime, service, run };
  } catch (error) {
    sendManagementError(res, error);
    return;
  }
}

export function registerWorkspaceChannelManagementRoutes(
  app: Application,
  deps: RegisterWorkspaceChannelManagementRoutesDeps,
): void {
  const primary: RuntimeResolver = () => deps.primaryRuntime;
  const qualified: RuntimeResolver = (req, res) =>
    resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );

  const register = (prefix: string, resolveRuntime: RuntimeResolver) => {
    const qrLoginStart = deps.mutate({ strict: true });
    const qrLoginRead = deps.mutate({ strict: true });
    const qrLoginCancel = deps.mutate({ strict: true });
    const pairingRead = deps.mutate({ strict: true });
    const pairingApprove = deps.mutate({ strict: true });
    const pairingApprovalsRead = deps.mutate({ strict: true });
    const pairingRevoke = deps.mutate({ strict: true });
    const upsert = deps.mutate({ strict: true });
    const remove = deps.mutate({ strict: true });
    const startup = deps.mutate({ strict: true });
    const start = deps.mutate({ strict: true });
    const stop = deps.mutate({ strict: true });
    const restart = deps.mutate({ strict: true });

    const target = (req: Request, res: Response) =>
      resolveTarget(
        req,
        res,
        resolveRuntime,
        deps.resolveService,
        deps.conversationRuntimeActivity,
      );
    const validateClient = (
      req: Request,
      res: Response,
      runtime: WorkspaceRuntime,
    ) => deps.parseAndValidateClientId(req, res, runtime) !== null;

    app.get(`${prefix}/channel-types`, async (req, res) => {
      const runtime = resolveRuntime(req, res);
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (
        runtime.provenance === 'live-conversation' &&
        !deps.conversationRuntimeActivity
      ) {
        sendConversationRuntimeUnavailable(res);
        return;
      }
      try {
        noStore(res);
        const catalog =
          runtime.provenance === 'live-conversation' &&
          deps.conversationRuntimeActivity
            ? await deps.conversationRuntimeActivity.run(() =>
                supportedChannelCatalog(),
              )
            : await supportedChannelCatalog();
        res.status(200).json(catalog);
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    app.get(`${prefix}/channels`, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      try {
        noStore(res);
        res.status(200).json(await resolved.run(() => resolved.service.list()));
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    app.get(`${prefix}/channels/events`, async (req, res) => {
      // Reading the journal needs the resolved workspace only: it is a
      // read-only view of files this workspace's Channels wrote, so it must
      // not depend on a Channel management service being available.
      const runtime = resolveRuntime(req, res);
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (!validateClient(req, res, runtime)) return;
      const query = parseEventsQuery(req, res);
      if (!query) return;
      try {
        noStore(res);
        // A managed Channel's working directory must canonicalize to this
        // workspace, so its journal lives in the workspace's own scope.
        const scopeDir = channelEventScopeDir(runtime.workspaceCwd);
        const result = await readChannelEvents({
          scopeDirs: [scopeDir],
          ...query,
        });
        // The management listing is scope-local, but workers run with the
        // merged settings; attach non-secret link metadata so events of
        // user/system-scope channels owned by this workspace stay linkable.
        // readSettingsSnapshot is side-effect-free (no process.env writes,
        // no corruption recovery) and resolves ${VAR} against the runtime's
        // effective environment, so one workspace's read can neither leak
        // into another's nor mutate the daemon. A corrupt or unreadable
        // settings layer throws; the journal itself must stay readable, so
        // degrade to unlinked rows instead of a 500.
        let channelLinkMeta: Record<string, unknown> = {};
        try {
          channelLinkMeta = channelLinkMetaForEvents(
            result.events,
            runtime.workspaceCwd,
            (cwd) => {
              const loaded = readSettingsSnapshot(cwd, {
                environment: runtime.env.effectiveEnv ?? deps.daemonEnv,
                workspaceTrusted: runtime.trusted,
              });
              const merged = loaded.merged as {
                channels?: Record<string, unknown>;
              };
              return merged.channels ?? {};
            },
          );
        } catch {
          // Link metadata is best-effort decoration on a diagnostic view.
        }
        res
          .status(200)
          .json(
            Object.keys(channelLinkMeta).length > 0
              ? { ...result, channelLinkMeta }
              : result,
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    app.post(
      `${prefix}/channels/:name/qr-login`,
      qrLoginStart,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved) return;
        const clientId = deps.parseAndValidateClientId(
          req,
          res,
          resolved.runtime,
        );
        if (clientId === null) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        try {
          noStore(res);
          const { view, attached } = await resolved.run(() =>
            resolved.service.startQrLogin(name, clientId ?? undefined),
          );
          res.status(attached ? 200 : 201).json({ ...view, attached });
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.get(
      `${prefix}/channel-qr-logins/:loginId`,
      qrLoginRead,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved) return;
        const clientId = deps.parseAndValidateClientId(
          req,
          res,
          resolved.runtime,
        );
        if (clientId === null) return;
        const loginId = req.params['loginId'];
        if (!loginId) {
          res.status(404).json({
            error: 'QR login id required',
            code: 'channel_qr_login_not_found',
          });
          return;
        }
        try {
          noStore(res);
          const view = resolved.service.qrLoginState(
            loginId,
            clientId ?? undefined,
          );
          if (!view) {
            res.status(404).json({
              error: `QR login ${loginId} not found`,
              code: 'channel_qr_login_not_found',
            });
            return;
          }
          res.status(200).json(view);
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.delete(
      `${prefix}/channel-qr-logins/:loginId`,
      qrLoginCancel,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved) return;
        const clientId = deps.parseAndValidateClientId(
          req,
          res,
          resolved.runtime,
        );
        if (clientId === null) return;
        const loginId = req.params['loginId'];
        if (!loginId) {
          res.status(404).json({
            error: 'QR login id required',
            code: 'channel_qr_login_not_found',
          });
          return;
        }
        try {
          noStore(res);
          const cancelled = resolved.service.cancelQrLogin(
            loginId,
            clientId ?? undefined,
          );
          const view = resolved.service.qrLoginState(
            loginId,
            clientId ?? undefined,
          );
          if (!cancelled || !view) {
            res.status(404).json({
              error: `QR login ${loginId} not found`,
              code: 'channel_qr_login_not_found',
            });
            return;
          }
          // Return the terminal view rather than an empty 204 so the caller can
          // render the outcome without a second read, matching sibling routes.
          res.status(200).json(view);
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.get(
      `${prefix}/channels/:name/pairing-requests`,
      pairingRead,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() => resolved.service.pairingRequests(name)),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.post(
      `${prefix}/channels/:name/pairing-requests/approve`,
      pairingApprove,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        const code = parsePairingCode(deps.safeBody(req), res);
        if (!code) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() =>
                resolved.service.approvePairing(name, code),
              ),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.get(
      `${prefix}/channels/:name/pairing-approvals`,
      pairingApprovalsRead,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() => resolved.service.pairingApprovals(name)),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.delete(
      `${prefix}/channels/:name/pairing-approvals`,
      pairingRevoke,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        const subject = parsePairingApprovalSubject(deps.safeBody(req), res);
        if (!subject) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() =>
                resolved.service.revokePairingApproval(name, subject),
              ),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.put(`${prefix}/channels/:name`, upsert, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      const name = parseInstanceName(req, res);
      if (!name) return;
      const request = parseUpsert(deps.safeBody(req), res);
      if (!request) return;
      try {
        noStore(res);
        res
          .status(200)
          .json(
            await resolved.run(() => resolved.service.upsert(name, request)),
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    app.delete(`${prefix}/channels/:name`, remove, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      const name = parseInstanceName(req, res);
      if (!name) return;
      const request = parseRevision(deps.safeBody(req), res);
      if (!request) return;
      try {
        noStore(res);
        res
          .status(200)
          .json(
            await resolved.run(() => resolved.service.remove(name, request)),
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    app.put(`${prefix}/channels/:name/startup`, startup, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      const name = parseInstanceName(req, res);
      if (!name) return;
      const request = parseStartup(deps.safeBody(req), res);
      if (!request) return;
      try {
        noStore(res);
        res
          .status(200)
          .json(
            await resolved.run(() =>
              resolved.service.setStartup(name, request),
            ),
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    const action = (
      operation: 'start' | 'stop' | 'restart',
      middleware: RequestHandler,
    ) => {
      app.post(
        `${prefix}/channels/:name/${operation}`,
        middleware,
        async (req, res) => {
          const resolved = await target(req, res);
          if (!resolved || !validateClient(req, res, resolved.runtime)) return;
          const name = parseInstanceName(req, res);
          if (!name) return;
          try {
            noStore(res);
            res
              .status(200)
              .json(
                await resolved.run(() => resolved.service[operation](name)),
              );
          } catch (error) {
            sendManagementError(res, error);
          }
        },
      );
    };
    action('start', start);
    action('stop', stop);
    action('restart', restart);
  };

  register('/workspace', primary);
  register('/workspaces/:workspace', qualified);
}
