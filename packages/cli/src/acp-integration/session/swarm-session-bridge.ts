/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from '@agentclientprotocol/sdk';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { ToolCallConfirmationDetails } from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  SwarmApprovalRequestEvent,
  SwarmCoordinatorWakeEvent,
  SwarmUpdateEvent,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';

export interface SwarmWakeNotificationMeta {
  swarmId: string;
  latestSeq: number;
  unreadCount: number;
  fromAgents: string[];
  reason: SwarmCoordinatorWakeEvent['reason'];
  summary: string;
  ts: number;
}

export interface SwarmWakeQueueEntry {
  displayText: string;
  modelText: string;
  taskId: string;
  status: 'completed' | 'failed' | 'killed' | 'running';
  kind: 'agent' | 'shell' | 'workflow' | 'monitor' | 'video' | 'peer';
  label?: string;
  structured?: {
    description?: string;
  };
  swarmWake?: SwarmWakeNotificationMeta;
}

export interface SwarmManagerEventSource {
  getSwarmId(): string;
  on?(
    event: string,
    listener: (...args: never[]) => void,
  ): (() => void) | unknown;
  off?(event: string, listener: (...args: never[]) => void): unknown;
  events?: {
    on?(
      event: string,
      listener: (...args: never[]) => void,
    ): (() => void) | unknown;
    off?(event: string, listener: (...args: never[]) => void): unknown;
  };
  onCoordinatorWake?(
    cb: (event: SwarmCoordinatorWakeEvent) => void,
  ): () => void;
}

const MAX_WAKE_LABEL_CHARS = 80;

function truncateSwarmLabel(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= MAX_WAKE_LABEL_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_WAKE_LABEL_CHARS - 1)}…`;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatSwarmWakeTexts(meta: SwarmWakeNotificationMeta): {
  taskId: string;
  label: string;
  displayText: string;
  modelText: string;
  description: string;
} {
  const taskId = `swarm:${meta.swarmId}:${meta.latestSeq}`;
  const fromList = meta.fromAgents.join(', ');
  const summaryText =
    meta.summary.trim() || `New swarm board activity at #${meta.latestSeq}`;
  const displayText = `[swarm ${meta.swarmId}] #${meta.latestSeq} (${meta.unreadCount} unread): ${summaryText}`;
  const label = truncateSwarmLabel(`[swarm] ${summaryText}`);
  const modelText = [
    `<swarm-wake swarm_id="${escapeXmlAttr(meta.swarmId)}" latest_seq="${meta.latestSeq}" unread="${meta.unreadCount}" reason="${escapeXmlAttr(meta.reason)}"${fromList ? ` from="${escapeXmlAttr(fromList)}"` : ''}>`,
    summaryText,
    'Use read_board to inspect unseen board posts and coordinate next steps.',
    '</swarm-wake>',
  ].join('\n');
  return {
    taskId,
    label,
    displayText,
    modelText,
    description: label,
  };
}

export function buildSwarmWakeNotification(
  event: SwarmCoordinatorWakeEvent,
): SwarmWakeQueueEntry & { swarmWake: SwarmWakeNotificationMeta } {
  const meta: SwarmWakeNotificationMeta = {
    swarmId: event.swarmId,
    latestSeq: event.latestSeq,
    unreadCount: event.unreadCount,
    fromAgents: [...new Set(event.fromAgents)],
    reason: event.reason,
    summary: event.summary,
    ts: event.ts,
  };
  const formatted = formatSwarmWakeTexts(meta);
  return {
    taskId: formatted.taskId,
    status: 'completed',
    kind: 'peer',
    label: formatted.label,
    displayText: formatted.displayText,
    modelText: formatted.modelText,
    structured: {
      description: formatted.description,
    },
    swarmWake: meta,
  };
}

export function mergeSwarmWakeEvents(
  prev: SwarmCoordinatorWakeEvent,
  next: SwarmCoordinatorWakeEvent,
): SwarmCoordinatorWakeEvent {
  const latestIsNext = next.latestSeq >= prev.latestSeq;
  return {
    swarmId: prev.swarmId,
    sessionId: prev.sessionId,
    latestSeq: Math.max(prev.latestSeq, next.latestSeq),
    unreadCount: latestIsNext
      ? Math.max(prev.unreadCount, next.unreadCount)
      : prev.unreadCount,
    fromAgents: [...new Set([...prev.fromAgents, ...next.fromAgents])],
    reason: latestIsNext ? next.reason : prev.reason,
    summary: latestIsNext ? next.summary : prev.summary,
    ts: Math.max(prev.ts, next.ts),
  };
}

/**
 * Coalesces a new Coordinator wake for `event.swarmId` into an already-pending
 * queued notification for the same swarm so bursty board posts collapse into a
 * single wake carrying the highest `latestSeq`. Preserves `existing.taskId` so
 * persisted background-notification delivery markers still match on drain.
 */
export function coalescePendingSwarmWake<T extends SwarmWakeQueueEntry>(
  queue: T[],
  event: SwarmCoordinatorWakeEvent,
): boolean {
  const existing = queue.find(
    (entry) => entry.swarmWake?.swarmId === event.swarmId,
  );
  if (!existing || !existing.swarmWake) {
    return false;
  }
  const prev = existing.swarmWake;
  const latestSeq = Math.max(prev.latestSeq, event.latestSeq);
  const mergedFromAgents = [
    ...new Set([...prev.fromAgents, ...event.fromAgents]),
  ];
  const mergedMeta: SwarmWakeNotificationMeta = {
    swarmId: event.swarmId,
    latestSeq,
    unreadCount:
      event.latestSeq >= prev.latestSeq
        ? Math.max(prev.unreadCount, event.unreadCount)
        : prev.unreadCount,
    fromAgents: mergedFromAgents,
    reason: event.latestSeq >= prev.latestSeq ? event.reason : prev.reason,
    summary: event.latestSeq >= prev.latestSeq ? event.summary : prev.summary,
    ts: Math.max(prev.ts, event.ts),
  };
  const formatted = formatSwarmWakeTexts(mergedMeta);
  existing.swarmWake = mergedMeta;
  existing.label = formatted.label;
  existing.displayText = formatted.displayText;
  existing.modelText = formatted.modelText;
  existing.structured = {
    ...existing.structured,
    description: formatted.description,
  };
  return true;
}

export interface SwarmApprovalRouteDeps {
  sessionId: string;
  configSessionId: string;
  signal: AbortSignal;
  resolveToolMetadata: (
    toolName: string,
    rawArgs: Record<string, unknown>,
  ) => {
    title: string;
    titleIsMachine?: boolean;
    locations?: ToolCallLocation[];
    kind?: ToolKind;
  };
  toPermissionOptions: (
    details: ToolCallConfirmationDetails,
    allowAlways: boolean,
  ) => RequestPermissionRequest['options'];
  buildPermissionRequestContent: (
    details: ToolCallConfirmationDetails,
  ) => ToolCallContent[];
  resolvePermissionOutcome: (
    response: RequestPermissionResponse,
    options: RequestPermissionRequest['options'],
    details: ToolCallConfirmationDetails,
  ) => { outcome: ToolConfirmationOutcome };
  requestPermissionQueued: (
    params: RequestPermissionRequest,
    signal: AbortSignal,
    agentId?: string,
  ) => Promise<RequestPermissionResponse>;
  finishApprovalToolCall: (
    toolCall: RequestPermissionRequest['toolCall'],
    approved: boolean,
  ) => Promise<void>;
  logError: (message: string, error: unknown) => void;
}

/**
 * Routes a single per-session `SWARM_APPROVAL_REQUEST` strictly through the
 * owning ACP `Session`'s permission channel. Never reads or mutates any
 * process-global singleton.
 */
export async function routeSwarmApprovalRequest(
  event: SwarmApprovalRequestEvent,
  deps: SwarmApprovalRouteDeps,
): Promise<void> {
  if (
    event.sessionId !== deps.sessionId &&
    event.sessionId !== deps.configSessionId
  ) {
    return;
  }

  const confirmationDetails = {
    ...event.confirmationDetails,
    onConfirm: async () => {},
  } as ToolCallConfirmationDetails;

  const permissionOptions = deps.toPermissionOptions(confirmationDetails, true);
  const offeredPermissionOptions = permissionOptions.map((option) => ({
    ...option,
  }));
  const content: ToolCallContent[] =
    confirmationDetails.type === 'edit'
      ? [
          ...(confirmationDetails.warnings ?? []).map((warning) => ({
            type: 'content' as const,
            content: { type: 'text' as const, text: warning },
          })),
          ...(confirmationDetails.fileDiff
            ? [
                {
                  type: 'content' as const,
                  content: {
                    type: 'text' as const,
                    text: confirmationDetails.fileDiff,
                  },
                },
              ]
            : []),
        ]
      : deps.buildPermissionRequestContent(confirmationDetails);

  const rawArgs = event.toolInput ?? {};
  const { title, titleIsMachine, locations, kind } = deps.resolveToolMetadata(
    event.toolName,
    rawArgs,
  );
  const toolCallId = `swarm:${deps.sessionId}:${event.swarmId}:${event.memberName}:${event.callId}`;
  const params: RequestPermissionRequest = {
    sessionId: deps.sessionId,
    options: permissionOptions,
    toolCall: {
      toolCallId,
      status: 'pending',
      title: `[${event.memberName}] ${title}`,
      content,
      locations,
      kind,
      rawInput: rawArgs,
      _meta: {
        toolName: event.toolName,
        ...(titleIsMachine !== undefined ? { titleIsMachine } : {}),
        swarmApproval: true,
        swarmId: event.swarmId,
        swarmMemberName: event.memberName,
        ...(event.memberColor ? { swarmMemberColor: event.memberColor } : {}),
        [META_KEYS.backgroundApproval]: true,
      },
    },
  };

  try {
    const response = await deps.requestPermissionQueued(
      params,
      deps.signal,
      event.agentId,
    );
    const { outcome } = deps.resolvePermissionOutcome(
      response,
      offeredPermissionOptions,
      confirmationDetails,
    );
    await Promise.resolve(event.respond(outcome));
    const approved = outcome !== ToolConfirmationOutcome.Cancel;
    await deps.finishApprovalToolCall(params.toolCall, approved);
  } catch (error) {
    deps.logError('Swarm worker permission request failed:', error);
    try {
      await Promise.resolve(event.respond(ToolConfirmationOutcome.Cancel));
    } catch (respondError) {
      deps.logError(
        'Failed to deliver Cancel response for swarm worker approval:',
        respondError,
      );
    }
    await deps.finishApprovalToolCall(params.toolCall, false);
  }
}

function subscribeManagerEvent<T>(
  manager: SwarmManagerEventSource,
  eventName: string,
  handler: (payload: T) => void,
): () => void {
  const listener = handler as unknown as (...args: never[]) => void;
  if (typeof manager.on === 'function') {
    const maybeUnsub = manager.on(eventName, listener);
    if (typeof maybeUnsub === 'function') {
      return maybeUnsub as () => void;
    }
    return () => {
      manager.off?.(eventName, listener);
      manager.events?.off?.(eventName, listener);
    };
  }
  if (typeof manager.events?.on === 'function') {
    const maybeUnsub = manager.events.on(eventName, listener);
    if (typeof maybeUnsub === 'function') {
      return maybeUnsub as () => void;
    }
    return () => {
      manager.events?.off?.(eventName, listener);
    };
  }
  return () => {};
}

export interface BindSwarmManagerHandlers {
  sessionId: string;
  isDisposed: () => boolean;
  sendSwarmUpdatedNotification: (payload: {
    sessionId: string;
    swarmId: string;
    head: number;
    revision: number;
  }) => void;
  onApprovalRequest: (event: SwarmApprovalRequestEvent) => void;
  onCoordinatorWake: (event: SwarmCoordinatorWakeEvent) => void;
}

/**
 * Binds one ACP `Session` to its own `SwarmManager` instance for:
 * - lightweight `swarm_updated` SSE invalidation notifications
 * - per-session `SWARM_APPROVAL_REQUEST` permission routing
 * - Coordinator wake delivery
 */
export function bindSwarmManagerToSession(
  manager: SwarmManagerEventSource,
  handlers: BindSwarmManagerHandlers,
): () => void {
  const unsubUpdate = subscribeManagerEvent<SwarmUpdateEvent>(
    manager,
    'swarm_updated',
    (event) => {
      if (handlers.isDisposed()) return;
      handlers.sendSwarmUpdatedNotification({
        sessionId: handlers.sessionId,
        swarmId: event.swarmId,
        head: event.head,
        revision: event.revision,
      });
    },
  );

  const unsubApproval = subscribeManagerEvent<SwarmApprovalRequestEvent>(
    manager,
    'swarm_approval_request',
    (event) => {
      if (handlers.isDisposed()) return;
      handlers.onApprovalRequest(event);
    },
  );

  let unsubWake: () => void;
  if (typeof manager.onCoordinatorWake === 'function') {
    unsubWake = manager.onCoordinatorWake((event) => {
      if (handlers.isDisposed()) return;
      handlers.onCoordinatorWake(event);
    });
  } else {
    unsubWake = subscribeManagerEvent<SwarmCoordinatorWakeEvent>(
      manager,
      'swarm_coordinator_wake',
      (event) => {
        if (handlers.isDisposed()) return;
        handlers.onCoordinatorWake(event);
      },
    );
  }

  return () => {
    unsubUpdate();
    unsubApproval();
    unsubWake();
  };
}

export function emitSwarmUpdatedExtNotification(
  client: {
    extNotification?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<void>;
  },
  payload: {
    sessionId: string;
    swarmId: string;
    head: number;
    revision: number;
  },
  onError?: (error: unknown) => void,
): void {
  if (typeof client.extNotification !== 'function') return;
  void client
    .extNotification(CHILD_NOTIFICATIONS.swarmUpdated, payload)
    .catch((error) => {
      onError?.(error);
    });
}
