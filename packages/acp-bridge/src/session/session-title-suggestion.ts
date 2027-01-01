/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type { SessionTitleSuggestParams } from '@qwen-code/acp-protocol/child/families/generation.js';
import { SessionConflictError, SessionNotFoundError } from '../bridgeErrors.js';
import type {
  BridgeClientRequestContext,
  BridgeSessionRecapResult,
  BridgeSessionTitleSuggestionReason,
  BridgeSessionTitleSuggestionResult,
  BridgeSuggestSessionTitleOptions,
} from '../bridgeTypes.js';
import { requestChild } from '../channel/request-child.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';

export const SESSION_TITLE_SUGGESTION_TIMEOUT_MS = 30_000;

// Exhaustive map so adding a member to BridgeSessionTitleSuggestionReason
// without listing it here is a compile error, not a silently stripped reason.
const SUGGESTION_REASON_ALLOWLIST: Record<
  BridgeSessionTitleSuggestionReason,
  true
> = {
  empty_history: true,
  no_model: true,
  no_client: true,
  empty_result: true,
  aborted: true,
  rate_limited: true,
  auth_error: true,
  network_error: true,
  timeout: true,
  invalid_response: true,
  model_error: true,
  transcript_too_large: true,
};
const VALID_SUGGESTION_REASONS = new Set<BridgeSessionTitleSuggestionReason>(
  Object.keys(
    SUGGESTION_REASON_ALLOWLIST,
  ) as BridgeSessionTitleSuggestionReason[],
);

export interface TitleSuggestionSessionEntry {
  readonly sessionId: string;
  readonly connection: ClientSideConnection;
}

export interface TitleSuggestionChannelInfo {
  readonly connection: ClientSideConnection;
  readonly harness: { readonly isDying: boolean };
}

export interface SessionTitleSuggestionDeps<
  TEntry extends TitleSuggestionSessionEntry = TitleSuggestionSessionEntry,
  TInfo extends TitleSuggestionChannelInfo = TitleSuggestionChannelInfo,
> {
  readonly getLiveEntry: (sessionId: string) => TEntry | undefined;
  readonly channelInfoForEntry: (entry: TEntry) => TInfo | undefined;
  readonly beginSideRequest: (entry: TEntry) => () => void;
  readonly resolveTrustedClientId: (entry: TEntry, clientId?: string) => void;
  readonly getTransportClosedReject: (entry: TEntry) => Promise<never>;
  readonly getChannelClosedReject: (info: TInfo) => Promise<never>;
  readonly withEnsuredWorkspaceControl: <T>(
    fn: (info: TInfo) => Promise<T>,
  ) => Promise<T>;
  readonly raceLongLived: <T>(
    primary: Promise<T>,
    closedReject: Promise<never>,
  ) => Promise<T>;
  readonly withTimeout: <T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
  ) => Promise<T>;
  readonly recapTimeoutMs: number;
  readonly onDiagnosticLine?: (line: string, level: 'info' | 'warn') => void;
}

function normalizeSuggestionReason(
  value: unknown,
): BridgeSessionTitleSuggestionReason | undefined {
  if (
    typeof value === 'string' &&
    VALID_SUGGESTION_REASONS.has(value as BridgeSessionTitleSuggestionReason)
  ) {
    return value as BridgeSessionTitleSuggestionReason;
  }
  return undefined;
}

function mapTitleSuggestionRpcError(sessionId: string, err: unknown): never {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    const data = (err as { data?: unknown }).data;
    const errorKind =
      data && typeof data === 'object'
        ? (data as { errorKind?: unknown }).errorKind
        : undefined;
    if (errorKind === 'session_conflict') {
      throw new SessionConflictError(sessionId);
    }
    if (code === -32002 || errorKind === 'session_not_found') {
      throw new SessionNotFoundError(sessionId);
    }
  }
  throw err;
}

function normalizeTitleSuggestionResponse(
  sessionId: string,
  raw: unknown,
): BridgeSessionTitleSuggestionResult {
  const record =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const title =
    typeof record['title'] === 'string' && record['title'].trim().length > 0
      ? record['title'].trim()
      : null;
  const reason =
    title === null ? normalizeSuggestionReason(record['reason']) : undefined;
  return {
    sessionId,
    title,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export async function runGenerateSessionRecap<
  TEntry extends TitleSuggestionSessionEntry,
  TInfo extends TitleSuggestionChannelInfo,
>(
  deps: SessionTitleSuggestionDeps<TEntry, TInfo>,
  sessionId: string,
  trigger?: 'automatic',
): Promise<BridgeSessionRecapResult> {
  const entry = deps.getLiveEntry(sessionId);
  if (!entry) throw new SessionNotFoundError(sessionId);
  const info = deps.channelInfoForEntry(entry);
  if (!info || info.harness.isDying) throw new SessionNotFoundError(sessionId);
  deps.onDiagnosticLine?.(
    `qwen serve: bridge generateSessionRecap dispatching ext-method for session=${sessionId}`,
    'info',
  );
  const endSideRequest = deps.beginSideRequest(entry);
  let response: BridgeSessionRecapResult;
  try {
    response = await deps.raceLongLived(
      deps.withTimeout(
        requestChild(entry.connection, SERVE_CONTROL_EXT_METHODS.sessionRecap, {
          sessionId,
          ...(trigger && { trigger }),
        }),
        deps.recapTimeoutMs,
        SERVE_CONTROL_EXT_METHODS.sessionRecap,
      ),
      deps.getTransportClosedReject(entry),
    );
  } finally {
    endSideRequest();
  }
  deps.onDiagnosticLine?.(
    `qwen serve: bridge generateSessionRecap completed for session=${sessionId} recap=${response.recap ? `len=${response.recap.length}` : 'null'}`,
    'info',
  );
  return {
    sessionId: entry.sessionId,
    recap: response.recap ?? null,
    ...(response.outcome && { outcome: response.outcome }),
    ...(response.contentVersion && { contentVersion: response.contentVersion }),
  };
}

export async function runSuggestSessionTitle<
  TEntry extends TitleSuggestionSessionEntry,
  TInfo extends TitleSuggestionChannelInfo,
>(
  deps: SessionTitleSuggestionDeps<TEntry, TInfo>,
  sessionId: string,
  options?: BridgeSuggestSessionTitleOptions,
  context?: BridgeClientRequestContext,
): Promise<BridgeSessionTitleSuggestionResult> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return { sessionId, title: null, reason: 'aborted' };
  }

  const requestId = randomUUID();
  const payload: SessionTitleSuggestParams = {
    sessionId,
    requestId,
    ...(options?.archiveState !== undefined
      ? { archiveState: options.archiveState }
      : {}),
    ...(options?.storageSessionId !== undefined
      ? { storageSessionId: options.storageSessionId }
      : {}),
  };

  const invokeWithAbort = async (
    connection: ClientSideConnection,
    closedReject: Promise<never>,
  ): Promise<BridgeSessionTitleSuggestionResult> => {
    if (signal?.aborted) {
      return { sessionId, title: null, reason: 'aborted' };
    }
    let cancelSent = false;
    let resolveAbort:
      | ((value: BridgeSessionTitleSuggestionResult) => void)
      | undefined;
    const abortPromise = signal
      ? new Promise<BridgeSessionTitleSuggestionResult>((resolve) => {
          resolveAbort = resolve;
        })
      : undefined;

    const onAbort = () => {
      if (!cancelSent) {
        cancelSent = true;
        void requestChild(
          connection,
          SERVE_CONTROL_EXT_METHODS.sessionTitleSuggestCancel,
          { requestId },
        ).catch(() => undefined);
      }
      resolveAbort?.({ sessionId, title: null, reason: 'aborted' });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const rpcPromise = deps
      .raceLongLived(
        deps.withTimeout(
          requestChild(
            connection,
            SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
            payload,
          ),
          SESSION_TITLE_SUGGESTION_TIMEOUT_MS,
          SERVE_CONTROL_EXT_METHODS.sessionTitleSuggest,
        ),
        closedReject,
      )
      .then((raw) => normalizeTitleSuggestionResponse(sessionId, raw))
      .catch((err: unknown) => mapTitleSuggestionRpcError(sessionId, err));

    // Attach a no-op rejection handler when racing with abortPromise so a
    // post-abort RPC failure never triggers an unhandledRejection.
    if (abortPromise) {
      rpcPromise.catch(() => undefined);
    }

    try {
      const result = abortPromise
        ? await Promise.race([rpcPromise, abortPromise])
        : await rpcPromise;
      return result;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };

  const liveEntry = deps.getLiveEntry(sessionId);
  // Trust is checked whenever a live entry exists, even if its channel is
  // missing or dying: the workspace-control fallback below must not serve a
  // live session's transcript to a client that was never attached to it.
  if (liveEntry) {
    deps.resolveTrustedClientId(liveEntry, context?.clientId);
  }
  const liveInfo = liveEntry ? deps.channelInfoForEntry(liveEntry) : undefined;
  if (liveEntry && liveInfo && !liveInfo.harness.isDying) {
    const endSideRequest = deps.beginSideRequest(liveEntry);
    try {
      return await invokeWithAbort(
        liveEntry.connection,
        deps.getTransportClosedReject(liveEntry),
      );
    } finally {
      endSideRequest();
    }
  }

  return await deps.withEnsuredWorkspaceControl(async (info) =>
    invokeWithAbort(info.connection, deps.getChannelClosedReject(info)),
  );
}
