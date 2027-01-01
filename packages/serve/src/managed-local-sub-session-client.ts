/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import { parseManagedLocalJavaUrl } from './managed-local-web.js';
import { isManagedLocalWorkerManagementUrl } from './managed-local-worker-management.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MUTATION_RETRY_DELAY_MS = 250;
const MAX_SSE_BUFFER_CHARS = 1_048_576;
const MAX_ERROR_DETAIL_CHARS = 400;

export interface ManagedLocalWorkerAvailabilityConfig {
  publicUrl: string;
  managementToken?: string;
  tenantId: string;
  actorId: string;
}

export interface ManagedLocalSubSessionClientOptions {
  javaUrl: string;
  signingKey: string;
  tenantId: string;
  actorId: string;
  agentId: string;
  productScope: string;
  workerManagement?: ManagedLocalWorkerAvailabilityConfig;
  fetch?: typeof globalThis.fetch;
  requestTimeoutMs?: number;
  mutationRetryDelayMs?: number;
}

export interface ManagedWorkspaceSummary {
  workspaceId: string;
  displayName: string;
  state?: string;
  accessRole?: string;
  canCreateSessions: boolean;
}

export interface ManagedSessionOptions {
  approvalMode?: string;
  availableApprovalModes: string[];
  modelSelectionSupported: boolean;
  reasoningEffortSupported: boolean;
}

export interface ManagedSessionInfo {
  sessionId: string;
  title?: string;
  status?: string;
  lastSequence: number;
  workspaceId?: string;
  workspaceDisplayName?: string;
  approvalMode?: string;
  activeTurn?: {
    turnId: string;
    status?: string;
    errorCode?: string;
  };
}

export interface ManagedSessionApprovalInfo {
  approvalMode?: string;
  availableApprovalModes: string[];
}

export interface ManagedAdmissionResult {
  sessionId: string;
  turnId: string;
  operationId?: string;
}

export interface ManagedCreateSessionInput {
  workspaceId: string;
  prompt: string;
  idempotencyKey: string;
  title?: string;
  approvalMode?: string;
  modelId?: string;
  reasoningEffort?: string;
}

export interface ManagedSubmitTurnInput {
  sessionId: string;
  prompt: string;
  idempotencyKey: string;
}

export interface ManagedCancelTurnInput {
  sessionId: string;
  turnId: string;
  idempotencyKey: string;
}

export interface ManagedEventRecord {
  sequenceId?: number;
  eventId?: string;
  sessionId?: string;
  turnId?: string;
  type: string;
  data: Record<string, unknown>;
}

export interface ManagedTranscriptItem {
  itemId?: string;
  turnId?: string;
  type?: string;
  role?: string;
  content: Array<{ type?: string; text?: string }>;
}

export interface ManagedTranscript {
  items: ManagedTranscriptItem[];
  events: ManagedEventRecord[];
  coveredSequence: number;
  lastSequence: number;
}

export interface ManagedActionSummary {
  actionId: string;
  turnId?: string;
  state: string;
}

export type ManagedStreamFrame =
  | { kind: 'event'; event: ManagedEventRecord }
  | { kind: 'resync_required' };

export interface ManagedPersonalWorkerCheckResult {
  nodeId: string;
  nodeDisplayName?: string;
}

export class ManagedLocalSubSessionClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options?: { status?: number; retryable?: boolean },
  ) {
    super(message);
    this.name = 'ManagedLocalSubSessionClientError';
    this.code = code;
    this.status = options?.status;
    this.retryable = options?.retryable ?? false;
  }
}

export interface ManagedLocalSubSessionClient {
  readonly productScope: string;
  readonly tenantId: string;
  readonly agentId: string;
  getWorkspace(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<ManagedWorkspaceSummary>;
  getSessionOptions(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<ManagedSessionOptions>;
  checkPersonalWorkerAvailability(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<ManagedPersonalWorkerCheckResult | undefined>;
  createSession(
    input: ManagedCreateSessionInput,
    signal?: AbortSignal,
  ): Promise<ManagedAdmissionResult>;
  getSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ManagedSessionInfo>;
  getSessionApproval(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ManagedSessionApprovalInfo>;
  submitTurn(
    input: ManagedSubmitTurnInput,
    signal?: AbortSignal,
  ): Promise<ManagedAdmissionResult>;
  cancelTurn(
    input: ManagedCancelTurnInput,
    signal?: AbortSignal,
  ): Promise<void>;
  queryTranscript(
    sessionId: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<ManagedTranscript>;
  queryActions(
    sessionId: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<ManagedActionSummary[]>;
  streamEvents(
    sessionId: string,
    afterSequence: number,
    signal?: AbortSignal,
  ): AsyncIterable<ManagedStreamFrame>;
}

function sha256Hex(parts: readonly string[], length: number): string {
  return createHash('sha256')
    .update(parts.join('\0'))
    .digest('hex')
    .slice(0, length);
}

export function buildManagedCreateIdempotencyKey(
  callerWorkspaceId: string,
  callerSessionId: string,
  token: string,
): string {
  return `dw1:c:${sha256Hex([callerWorkspaceId, callerSessionId, token], 32)}`;
}

export function buildManagedTurnIdempotencyKey(
  callerWorkspaceId: string,
  callerSessionId: string,
  token: string,
): string {
  return `dw1:t:${sha256Hex([callerWorkspaceId, callerSessionId, token], 32)}`;
}

export function buildManagedCancelIdempotencyKey(
  managedSessionId: string,
  managedTurnId: string,
): string {
  return `dw1:x:${sha256Hex([managedSessionId, managedTurnId], 32)}`;
}

/**
 * Deterministic 36-char UUID binding a Managed Workspace for confirmation-time
 * generation checks without registering anything in local `WorkspaceRegistry`.
 */
export function deriveManagedWorkspaceGeneration(
  productScope: string,
  tenantId: string,
  managedWorkspaceId: string,
): string {
  const hex = sha256Hex(
    [
      'managed-workspace-generation/1',
      productScope,
      tenantId,
      managedWorkspaceId,
    ],
    32,
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function sanitizeText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out.length > MAX_ERROR_DETAIL_CHARS
    ? `${out.slice(0, MAX_ERROR_DETAIL_CHARS)}...`
    : out;
}

function parseUpstreamError(
  rawBody: string,
  status: number,
  secrets: readonly string[],
): { code: string; message: string } {
  let code = `http_${status}`;
  let message = `Managed control plane returned HTTP ${status}.`;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (isRecord(parsed)) {
      const nested = isRecord(parsed['error']) ? parsed['error'] : parsed;
      const parsedCode = asNonEmptyString(nested['code']);
      const parsedMessage =
        asNonEmptyString(nested['message']) ??
        (typeof parsed['error'] === 'string'
          ? asNonEmptyString(parsed['error'])
          : undefined);
      if (parsedCode) code = parsedCode;
      if (parsedMessage) message = parsedMessage;
    }
  } catch {
    const trimmed = rawBody.trim();
    if (trimmed.length > 0) {
      message = trimmed;
    }
  }
  return {
    code: sanitizeText(code, secrets),
    message: sanitizeText(message, secrets),
  };
}

function createCombinedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new ManagedLocalSubSessionClientError(
        'request_timeout',
        `Managed control plane request timed out after ${timeoutMs}ms.`,
        { retryable: true },
      ),
    );
  }, timeoutMs);
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new Error('Aborted'));
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      controller.abort(callerSignal.reason ?? new Error('Aborted'));
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

async function delayWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) return;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseEventRecord(value: unknown): ManagedEventRecord | undefined {
  if (!isRecord(value)) return undefined;
  const type = asNonEmptyString(value['type']);
  if (!type) return undefined;
  const data = isRecord(value['data']) ? value['data'] : {};
  return {
    sequenceId: asNumber(value['sequenceId']),
    eventId: asNonEmptyString(value['eventId']),
    sessionId: asNonEmptyString(value['sessionId']),
    turnId: asNonEmptyString(value['turnId']),
    type,
    data,
  };
}

function parseSseFrame(rawFrame: string): ManagedStreamFrame | undefined {
  let eventName = '';
  const dataLines: string[] = [];
  for (const rawLine of rawFrame.split(/\r?\n/)) {
    if (rawLine.length === 0 || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  const normalizedEvent = eventName.trim().toLowerCase();
  if (normalizedEvent === 'resync_required') {
    return { kind: 'resync_required' };
  }
  if (dataLines.length === 0) return undefined;
  const payload = dataLines.join('\n').trim();
  if (payload.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (isRecord(parsed)) {
    const code = asNonEmptyString(parsed['code'])?.toLowerCase();
    const type = asNonEmptyString(parsed['type'])?.toLowerCase();
    if (code === 'resync_required' || type === 'resync_required') {
      return { kind: 'resync_required' };
    }
  }
  const record = parseEventRecord(parsed);
  if (!record) return undefined;
  return { kind: 'event', event: record };
}

function nextFrameBoundary(
  buffer: string,
): { index: number; separatorLength: number } | undefined {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return undefined;
  if (lf !== -1 && (crlf === -1 || lf < crlf)) {
    return { index: lf, separatorLength: 2 };
  }
  return { index: crlf, separatorLength: 4 };
}

export function extractAssistantTextForTurn(
  transcript: ManagedTranscript,
  turnId: string,
): string {
  const parts: string[] = [];
  for (const item of transcript.items) {
    if (item.turnId !== turnId || item.role !== 'assistant') continue;
    for (const part of item.content) {
      if (part.type === 'output_text' && typeof part.text === 'string') {
        parts.push(part.text);
      }
    }
  }
  return parts.join('');
}

export function findTerminalTurnOutcomeInTranscript(
  transcript: ManagedTranscript,
  turnId: string,
):
  | { status: 'completed' | 'failed' | 'cancelled'; error?: string }
  | undefined {
  for (let i = transcript.events.length - 1; i >= 0; i -= 1) {
    const event = transcript.events[i]!;
    if (event.turnId !== turnId) continue;
    if (event.type === 'turn.completed') {
      return { status: 'completed' };
    }
    if (event.type === 'turn.cancelled') {
      return { status: 'cancelled' };
    }
    if (event.type === 'turn.failed') {
      const error =
        asNonEmptyString(event.data['message']) ??
        asNonEmptyString(event.data['code']) ??
        asNonEmptyString(event.data['error']) ??
        'Managed turn failed.';
      return { status: 'failed', error };
    }
  }
  return undefined;
}

export function createManagedLocalSubSessionClient(
  options: ManagedLocalSubSessionClientOptions,
): ManagedLocalSubSessionClient {
  const javaBase = parseManagedLocalJavaUrl(options.javaUrl);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const mutationRetryDelayMs =
    options.mutationRetryDelayMs ?? DEFAULT_MUTATION_RETRY_DELAY_MS;

  let workerBaseOrigin: string | undefined;
  if (options.workerManagement) {
    if (
      !isManagedLocalWorkerManagementUrl(options.workerManagement.publicUrl)
    ) {
      throw new ManagedLocalSubSessionClientError(
        'invalid_worker_gateway_url',
        'Managed worker gateway URL must be an http/https URL without credentials.',
      );
    }
    workerBaseOrigin = new URL(options.workerManagement.publicUrl).origin;
  }

  const secrets: string[] = [
    options.signingKey,
    ...(options.workerManagement?.managementToken
      ? [options.workerManagement.managementToken]
      : []),
  ];

  async function postJsonOnce(
    apiPath: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const bodyText = JSON.stringify(payload);
    const bodyBuffer = Buffer.from(bodyText, 'utf8');
    const authHeaders = signedManagedHeaders({
      method: 'POST',
      path: apiPath,
      body: bodyBuffer,
      signingKey: options.signingKey,
      tenantId: options.tenantId,
      actorId: options.actorId,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
    const { signal: combinedSignal, cleanup } = createCombinedSignal(
      signal,
      requestTimeoutMs,
    );
    try {
      const response = await fetchFn(new URL(apiPath, javaBase), {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: bodyBuffer,
        redirect: 'error',
        signal: combinedSignal,
      });
      const text = await response.text();
      if (!response.ok) {
        const parsed = parseUpstreamError(text, response.status, secrets);
        const retryable =
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504;
        throw new ManagedLocalSubSessionClientError(
          parsed.code,
          parsed.message,
          { status: response.status, retryable },
        );
      }
      if (text.trim().length === 0) return {};
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          `Managed control plane returned invalid JSON for ${apiPath}.`,
        );
      }
    } catch (error) {
      if (error instanceof ManagedLocalSubSessionClientError) throw error;
      if (signal?.aborted) throw error;
      const detail = sanitizeText(
        error instanceof Error ? error.message : String(error),
        secrets,
      );
      throw new ManagedLocalSubSessionClientError(
        'control_plane_unreachable',
        `Managed control plane request to ${apiPath} failed: ${detail}`,
        { retryable: true },
      );
    } finally {
      cleanup();
    }
  }

  async function postIdempotentJson(
    apiPath: string,
    payload: Record<string, unknown>,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await postJsonOnce(apiPath, payload, idempotencyKey, signal);
      } catch (error) {
        if (
          attempt === 0 &&
          error instanceof ManagedLocalSubSessionClientError &&
          error.retryable &&
          !signal?.aborted
        ) {
          await delayWithSignal(mutationRetryDelayMs, signal);
          continue;
        }
        throw error;
      }
    }
    throw new ManagedLocalSubSessionClientError(
      'control_plane_unreachable',
      `Managed control plane request to ${apiPath} failed after retry.`,
    );
  }

  async function getWorkerGatewayJson(
    gatewayPath: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const wm = options.workerManagement;
    if (!wm || !workerBaseOrigin) {
      throw new ManagedLocalSubSessionClientError(
        'worker_gateway_unconfigured',
        'Personal Worker gateway is not configured.',
      );
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Qwen-Tenant-Id': wm.tenantId,
      'X-Qwen-Actor-Id': wm.actorId,
      ...(wm.managementToken
        ? { 'X-Qwen-Management-Token': wm.managementToken }
        : {}),
    };
    const { signal: combinedSignal, cleanup } = createCombinedSignal(
      signal,
      requestTimeoutMs,
    );
    try {
      const response = await fetchFn(new URL(gatewayPath, workerBaseOrigin), {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: combinedSignal,
      });
      const text = await response.text();
      if (!response.ok) {
        const parsed = parseUpstreamError(text, response.status, secrets);
        throw new ManagedLocalSubSessionClientError(
          'worker_gateway_unavailable',
          `Personal Worker gateway check failed (${response.status}): ${parsed.message}`,
          { status: response.status },
        );
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ManagedLocalSubSessionClientError(
          'worker_gateway_unavailable',
          `Personal Worker gateway returned invalid JSON for ${gatewayPath}.`,
        );
      }
    } catch (error) {
      if (error instanceof ManagedLocalSubSessionClientError) throw error;
      if (signal?.aborted) throw error;
      const detail = sanitizeText(
        error instanceof Error ? error.message : String(error),
        secrets,
      );
      throw new ManagedLocalSubSessionClientError(
        'worker_gateway_unavailable',
        `Personal Worker gateway check failed: ${detail}`,
      );
    } finally {
      cleanup();
    }
  }

  return {
    productScope: options.productScope,
    tenantId: options.tenantId,
    agentId: options.agentId,

    async getWorkspace(workspaceId, signal) {
      const raw = await postJsonOnce(
        '/api/agent/web-shell/v1/workspaces/get',
        { workspaceId },
        undefined,
        signal,
      );
      if (!isRecord(raw)) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed workspace lookup returned an invalid response.',
        );
      }
      const resolvedId = asNonEmptyString(raw['workspaceId']);
      if (!resolvedId) {
        throw new ManagedLocalSubSessionClientError(
          'workspace_not_found',
          `Managed workspace "${workspaceId}" was not found.`,
        );
      }
      return {
        workspaceId: resolvedId,
        displayName: asNonEmptyString(raw['displayName']) ?? resolvedId,
        state: asNonEmptyString(raw['state']),
        accessRole: asNonEmptyString(raw['accessRole']),
        canCreateSessions: raw['canCreateSessions'] !== false,
      };
    },

    async getSessionOptions(workspaceId, signal) {
      const raw = await postJsonOnce(
        '/api/agent/web-shell/v1/session-options/query',
        { agentId: options.agentId, workspaceId },
        undefined,
        signal,
      );
      if (!isRecord(raw)) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed session-options query returned an invalid response.',
        );
      }
      const availableApprovalModes = Array.isArray(
        raw['availableApprovalModes'],
      )
        ? raw['availableApprovalModes'].filter(
            (mode): mode is string => typeof mode === 'string',
          )
        : [];
      return {
        approvalMode: asNonEmptyString(raw['approvalMode']),
        availableApprovalModes,
        modelSelectionSupported: raw['modelSelectionSupported'] === true,
        reasoningEffortSupported: raw['reasoningEffortSupported'] === true,
      };
    },

    async checkPersonalWorkerAvailability(workspaceId, signal) {
      if (!workspaceId.startsWith('pw_') || !options.workerManagement) {
        return undefined;
      }
      const workspacesRaw = await getWorkerGatewayJson(
        '/v1/personal-workers/workspaces',
        signal,
      );
      const workspaceEntries =
        isRecord(workspacesRaw) && Array.isArray(workspacesRaw['workspaces'])
          ? workspacesRaw['workspaces']
          : undefined;
      if (!workspaceEntries) {
        throw new ManagedLocalSubSessionClientError(
          'worker_gateway_unavailable',
          'Personal Worker gateway returned an invalid workspaces response.',
        );
      }
      const matchedWorkspace = workspaceEntries.find(
        (entry) => isRecord(entry) && entry['workspaceId'] === workspaceId,
      );
      const nodeId = isRecord(matchedWorkspace)
        ? asNonEmptyString(matchedWorkspace['nodeId'])
        : undefined;
      if (!nodeId) {
        throw new ManagedLocalSubSessionClientError(
          'worker_workspace_unavailable',
          `Managed Personal Worker workspace "${workspaceId}" is not registered on an active worker node.`,
        );
      }

      const nodesRaw = await getWorkerGatewayJson(
        '/v1/personal-workers/nodes',
        signal,
      );
      const nodeEntries =
        isRecord(nodesRaw) && Array.isArray(nodesRaw['nodes'])
          ? nodesRaw['nodes']
          : undefined;
      if (!nodeEntries) {
        throw new ManagedLocalSubSessionClientError(
          'worker_gateway_unavailable',
          'Personal Worker gateway returned an invalid nodes response.',
        );
      }
      const node = nodeEntries.find(
        (entry) => isRecord(entry) && entry['nodeId'] === nodeId,
      );
      if (!isRecord(node)) {
        throw new ManagedLocalSubSessionClientError(
          'worker_node_offline',
          `Personal Worker node "${nodeId}" for managed workspace "${workspaceId}" was not found.`,
        );
      }
      const status = asNonEmptyString(node['status']);
      const online = node['online'];
      const onlineState = asNonEmptyString(node['onlineState']);
      const draining = node['draining'] === true;
      const nodeDisplayName = asNonEmptyString(node['displayName']);
      const label = nodeDisplayName
        ? `"${nodeDisplayName}" (${nodeId})`
        : nodeId;
      const isOnline =
        online === true || (online === undefined && onlineState === 'ONLINE');
      if (
        status !== 'ACTIVE' ||
        draining ||
        !isOnline ||
        onlineState === 'OFFLINE'
      ) {
        const reason =
          status !== 'ACTIVE'
            ? `status ${status ?? 'unknown'}`
            : draining
              ? 'draining'
              : 'offline';
        throw new ManagedLocalSubSessionClientError(
          'worker_node_offline',
          `Managed workspace "${workspaceId}" cannot accept tasks because Personal Worker node ${label} is ${reason}.`,
        );
      }
      return { nodeId, nodeDisplayName };
    },

    async createSession(input, signal) {
      const payload: Record<string, unknown> = {
        requestId: randomUUID(),
        idempotencyKey: input.idempotencyKey,
        agentId: options.agentId,
        workspace: { workspaceId: input.workspaceId },
        input: [{ type: 'input_text', text: input.prompt }],
        ...(input.title ? { title: input.title } : {}),
        ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
        ...(input.reasoningEffort
          ? { reasoningEffort: input.reasoningEffort }
          : {}),
      };
      const raw = await postIdempotentJson(
        '/api/agent/web-shell/v1/sessions/create',
        payload,
        input.idempotencyKey,
        signal,
      );
      if (!isRecord(raw)) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed session creation returned an invalid response.',
        );
      }
      const sessionId = asNonEmptyString(raw['sessionId']);
      const turnId = asNonEmptyString(raw['turnId']);
      if (!sessionId || !turnId) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed session creation response did not include sessionId and turnId.',
        );
      }
      return {
        sessionId,
        turnId,
        operationId: asNonEmptyString(raw['operationId']),
      };
    },

    async getSession(sessionId, signal) {
      const raw = await postJsonOnce(
        '/api/agent/web-shell/v1/sessions/get',
        { sessionId },
        undefined,
        signal,
      );
      if (!isRecord(raw)) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed session lookup returned an invalid response.',
        );
      }
      const resolvedId = asNonEmptyString(raw['sessionId']);
      if (!resolvedId) {
        throw new ManagedLocalSubSessionClientError(
          'session_not_found',
          `Managed session "${sessionId}" was not found.`,
        );
      }
      const workspace = isRecord(raw['workspace'])
        ? raw['workspace']
        : undefined;
      const activeTurnRaw = isRecord(raw['activeTurn'])
        ? raw['activeTurn']
        : undefined;
      const activeTurnId = activeTurnRaw
        ? asNonEmptyString(activeTurnRaw['turnId'])
        : undefined;
      return {
        sessionId: resolvedId,
        title: asNonEmptyString(raw['title']),
        status: asNonEmptyString(raw['status']),
        lastSequence: asNumber(raw['lastSequence']) ?? 0,
        workspaceId: workspace
          ? asNonEmptyString(workspace['workspaceId'])
          : asNonEmptyString(raw['workspaceId']),
        workspaceDisplayName: workspace
          ? asNonEmptyString(workspace['displayName'])
          : undefined,
        approvalMode: asNonEmptyString(raw['approvalMode']),
        ...(activeTurnId
          ? {
              activeTurn: {
                turnId: activeTurnId,
                status: asNonEmptyString(activeTurnRaw?.['status']),
                errorCode: asNonEmptyString(activeTurnRaw?.['errorCode']),
              },
            }
          : {}),
      };
    },

    async getSessionApproval(sessionId, signal) {
      const raw = await postJsonOnce(
        '/api/agent/web-shell/v1/session-approval/query',
        { sessionId },
        undefined,
        signal,
      );
      if (!isRecord(raw)) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed session-approval query returned an invalid response.',
        );
      }
      const availableApprovalModes = Array.isArray(
        raw['availableApprovalModes'],
      )
        ? raw['availableApprovalModes'].filter(
            (mode): mode is string => typeof mode === 'string',
          )
        : [];
      return {
        approvalMode: asNonEmptyString(raw['approvalMode']),
        availableApprovalModes,
      };
    },

    async submitTurn(input, signal) {
      const payload: Record<string, unknown> = {
        requestId: randomUUID(),
        sessionId: input.sessionId,
        idempotencyKey: input.idempotencyKey,
        input: [{ type: 'input_text', text: input.prompt }],
      };
      const raw = await postIdempotentJson(
        '/api/agent/web-shell/v1/turns/submit',
        payload,
        input.idempotencyKey,
        signal,
      );
      if (!isRecord(raw)) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed turn submission returned an invalid response.',
        );
      }
      const sessionId = asNonEmptyString(raw['sessionId']) ?? input.sessionId;
      const turnId = asNonEmptyString(raw['turnId']);
      if (!turnId) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed turn submission response did not include turnId.',
        );
      }
      return {
        sessionId,
        turnId,
        operationId: asNonEmptyString(raw['operationId']),
      };
    },

    async cancelTurn(input, signal) {
      const payload: Record<string, unknown> = {
        requestId: randomUUID(),
        sessionId: input.sessionId,
        turnId: input.turnId,
        idempotencyKey: input.idempotencyKey,
      };
      await postIdempotentJson(
        '/api/agent/web-shell/v1/turns/cancel',
        payload,
        input.idempotencyKey,
        signal,
      );
    },

    async queryTranscript(sessionId, limit = 100, signal) {
      const raw = await postJsonOnce(
        '/api/agent/web-shell/v1/transcript/query',
        { sessionId, limit },
        undefined,
        signal,
      );
      if (!isRecord(raw)) {
        throw new ManagedLocalSubSessionClientError(
          'invalid_response',
          'Managed transcript query returned an invalid response.',
        );
      }
      const items: ManagedTranscriptItem[] = [];
      if (Array.isArray(raw['items'])) {
        for (const entry of raw['items']) {
          if (!isRecord(entry)) continue;
          const contentRaw = Array.isArray(entry['content'])
            ? entry['content']
            : [];
          const content = contentRaw.filter(isRecord).map((part) => ({
            type: asNonEmptyString(part['type']),
            text: typeof part['text'] === 'string' ? part['text'] : undefined,
          }));
          items.push({
            itemId: asNonEmptyString(entry['itemId']),
            turnId: asNonEmptyString(entry['turnId']),
            type: asNonEmptyString(entry['type']),
            role: asNonEmptyString(entry['role']),
            content,
          });
        }
      }
      const events: ManagedEventRecord[] = [];
      if (Array.isArray(raw['events'])) {
        for (const entry of raw['events']) {
          const parsed = parseEventRecord(entry);
          if (parsed) events.push(parsed);
        }
      }
      return {
        items,
        events,
        coveredSequence: asNumber(raw['coveredSequence']) ?? 0,
        lastSequence: asNumber(raw['lastSequence']) ?? 0,
      };
    },

    async queryActions(sessionId, limit = 50, signal) {
      const raw = await postJsonOnce(
        '/api/agent/web-shell/v1/actions/query',
        { sessionId, limit },
        undefined,
        signal,
      );
      if (!isRecord(raw)) return [];
      const list = Array.isArray(raw['data'])
        ? raw['data']
        : Array.isArray(raw['actions'])
          ? raw['actions']
          : [];
      const actions: ManagedActionSummary[] = [];
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const actionId =
          asNonEmptyString(entry['actionId']) ?? asNonEmptyString(entry['id']);
        const state = asNonEmptyString(entry['state']);
        if (!actionId || !state) continue;
        actions.push({
          actionId,
          turnId: asNonEmptyString(entry['turnId']),
          state,
        });
      }
      return actions;
    },

    async *streamEvents(sessionId, afterSequence, signal) {
      const apiPath = '/api/agent/web-shell/v1/events/stream';
      const bodyBuffer = Buffer.from(
        JSON.stringify({ sessionId, afterSequence }),
        'utf8',
      );
      const authHeaders = signedManagedHeaders({
        method: 'POST',
        path: apiPath,
        body: bodyBuffer,
        signingKey: options.signingKey,
        tenantId: options.tenantId,
        actorId: options.actorId,
      });
      const response = await fetchFn(new URL(apiPath, javaBase), {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: bodyBuffer,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        const text = await response.text();
        const parsed = parseUpstreamError(text, response.status, secrets);
        throw new ManagedLocalSubSessionClientError(
          parsed.code,
          parsed.message,
          {
            status: response.status,
            retryable:
              response.status === 502 ||
              response.status === 503 ||
              response.status === 504,
          },
        );
      }
      if (!response.body) {
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > MAX_SSE_BUFFER_CHARS) {
            throw new ManagedLocalSubSessionClientError(
              'stream_buffer_overflow',
              'Managed event stream frame exceeded maximum buffer size.',
              { retryable: true },
            );
          }
          let boundary = nextFrameBoundary(buffer);
          while (boundary) {
            const rawFrame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary.separatorLength);
            const parsed = parseSseFrame(rawFrame);
            if (parsed) yield parsed;
            boundary = nextFrameBoundary(buffer);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim().length > 0) {
          const parsed = parseSseFrame(buffer);
          if (parsed) yield parsed;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    },
  };
}
