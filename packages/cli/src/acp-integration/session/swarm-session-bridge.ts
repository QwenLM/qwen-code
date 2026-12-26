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
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type { ToolCallConfirmationDetails } from '@qwen-code/qwen-code-core/tools/tools.js';
import { SwarmActivation } from '@qwen-code/qwen-code-core/tools/swarm-activation.js';
import type { SwarmManager } from '@qwen-code/qwen-code-core/agents/swarm/swarm-manager.js';
import {
  SwarmEventType,
  type SwarmApprovalRequestEvent,
  type SwarmCoordinatorWakeEvent,
  type SwarmUpdateEvent,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  buildPermissionRequestContent,
  resolvePermissionOutcome,
  toPermissionOptions,
} from './permissionUtils.js';

const debugLogger = createDebugLogger('SWARM_SESSION');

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
  status: string;
  kind: 'agent' | 'shell' | 'workflow' | 'monitor' | 'video' | 'peer';
  label?: string;
  structured?: {
    description?: string;
  };
  swarmWake?: SwarmWakeNotificationMeta;
}

export interface SwarmSessionEventMap {
  [SwarmEventType.SWARM_UPDATED]: SwarmUpdateEvent;
  [SwarmEventType.SWARM_APPROVAL_REQUEST]: SwarmApprovalRequestEvent;
  [SwarmEventType.SWARM_COORDINATOR_WAKE]: SwarmCoordinatorWakeEvent;
}

export type SwarmSessionEventName = keyof SwarmSessionEventMap;

export interface SwarmManagerEventSource {
  getSwarmId(): string;
  on<K extends SwarmSessionEventName>(
    event: K,
    listener: (payload: SwarmSessionEventMap[K]) => void,
  ): (() => void) | void;
  off?<K extends SwarmSessionEventName>(
    event: K,
    listener: (payload: SwarmSessionEventMap[K]) => void,
  ): void;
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
  // The reason is part of the delivery identity: a stall wake can carry the same
  // board head as an already-delivered mention wake, and the queue dedupes on
  // taskId, so omitting it would silently drop the stall.
  const taskId = `swarm:${meta.swarmId}:${meta.latestSeq}:${meta.reason}`;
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
  ) => { outcome: ToolConfirmationOutcome; answers?: Record<string, string> };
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
    const { outcome, answers } = deps.resolvePermissionOutcome(
      response,
      offeredPermissionOptions,
      confirmationDetails,
    );
    await Promise.resolve(event.respond(outcome, { answers }));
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

function subscribeManagerEvent<K extends SwarmSessionEventName>(
  manager: SwarmManagerEventSource,
  eventName: K,
  handler: (payload: SwarmSessionEventMap[K]) => void,
): () => void {
  const maybeUnsub = manager.on(eventName, handler);
  if (typeof maybeUnsub === 'function') {
    return maybeUnsub;
  }
  return () => {
    manager.off?.(eventName, handler);
  };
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
  const unsubUpdate = subscribeManagerEvent(
    manager,
    SwarmEventType.SWARM_UPDATED,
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

  // No `isDisposed` guard here: `closing` is set before the session unbinds, and
  // an approval dropped in that window would never be answered. The controller's
  // `#requestApproval` observes the same predicate and responds Cancel instead.
  const unsubApproval = subscribeManagerEvent(
    manager,
    SwarmEventType.SWARM_APPROVAL_REQUEST,
    (event) => {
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
    unsubWake = subscribeManagerEvent(
      manager,
      SwarmEventType.SWARM_COORDINATOR_WAKE,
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

export interface SwarmSessionPublicHandle {
  readonly sessionId: string;
  getConfig(): Config;
  enqueueBackgroundNotification(
    item: Omit<SwarmWakeQueueEntry, 'swarmWake'>,
  ): Promise<{ accepted: boolean }>;
}

export interface SwarmSessionControllerHooks {
  client: {
    extNotification?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<void>;
  };
  toolCallEmitter: {
    resolveToolMetadata: SwarmApprovalRouteDeps['resolveToolMetadata'];
  };
  isDisposed: () => boolean;
  getQueue: () => SwarmWakeQueueEntry[];
  enqueueLocal: (item: SwarmWakeQueueEntry) => void;
  kickDrain: () => void;
  requestPermission: SwarmApprovalRouteDeps['requestPermissionQueued'];
  finishApproval: SwarmApprovalRouteDeps['finishApprovalToolCall'];
}

const SWARM_DISPOSE_ABORT_REASON = 'session_disposed';

/**
 * Owns per-session Swarm manager binding, `/resume` auto-reattachment, `/swarm`
 * tool refresh, protected per-swarm coalesced Coordinator wake delivery, and
 * isolated per-session worker approval routing for a single ACP `Session`.
 */
export class SwarmSessionController {
  private approvalAbortController = new AbortController();
  private managerChangeListener?: (manager: SwarmManager | null) => void;
  private unbindManagerEvents?: () => void;
  private boundManager: SwarmManager | null = null;
  private readonly inflightWakes = new Map<string, SwarmCoordinatorWakeEvent>();

  constructor(
    private readonly session: SwarmSessionPublicHandle,
    private readonly hooks: SwarmSessionControllerHooks,
  ) {
    this.syncFromConfig();
    this.managerChangeListener = (manager) => {
      this.#bindManager(manager);
    };
    this.session.getConfig().onSwarmManagerChange?.(this.managerChangeListener);
  }

  syncFromConfig(): void {
    this.#bindManager(this.session.getConfig().getSwarmManager?.() ?? null);
  }

  async afterSlashCommand(slashCommandName: string | undefined): Promise<void> {
    const config = this.session.getConfig();
    if (slashCommandName !== 'swarm' || !config.isSwarmEnabled?.()) {
      return;
    }
    const activeSwarm = config.getSwarmManager?.() ?? null;
    this.#bindManager(activeSwarm);
    if (activeSwarm) {
      await config.getLlmClient?.()?.setTools?.();
    }
  }

  async maybeReactivateOnResume(): Promise<boolean> {
    if (this.hooks.isDisposed()) return false;
    const config = this.session.getConfig();
    if (!config.isSwarmEnabled?.()) return false;
    try {
      const result = await SwarmActivation.maybeReactivateOnResume(
        config,
        config.getSessionId(),
      );
      if (result.activated) {
        this.#bindManager(result.manager ?? config.getSwarmManager?.() ?? null);
        await config.getLlmClient?.()?.setTools?.();
        return true;
      }
    } catch (error) {
      debugLogger.warn(
        `Failed to reactivate Swarm on session resume [${this.session.sessionId}]: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return false;
  }

  dispose(): void {
    if (this.managerChangeListener) {
      this.session
        .getConfig()
        .onSwarmManagerChange?.(null, this.managerChangeListener);
      this.managerChangeListener = undefined;
    }
    this.unbindManagerEvents?.();
    this.unbindManagerEvents = undefined;
    this.boundManager = null;
    this.inflightWakes.clear();
    this.approvalAbortController.abort(SWARM_DISPOSE_ABORT_REASON);
  }

  #bindManager(manager: SwarmManager | null): void {
    if (this.boundManager === manager) {
      return;
    }
    this.unbindManagerEvents?.();
    this.unbindManagerEvents = undefined;
    if (this.boundManager) {
      this.approvalAbortController.abort(SWARM_DISPOSE_ABORT_REASON);
      this.approvalAbortController = new AbortController();
    }
    this.boundManager = manager;
    if (!manager || this.hooks.isDisposed()) {
      return;
    }
    this.unbindManagerEvents = bindSwarmManagerToSession(manager, {
      sessionId: this.session.sessionId,
      isDisposed: this.hooks.isDisposed,
      sendSwarmUpdatedNotification: (payload) => {
        emitSwarmUpdatedExtNotification(this.hooks.client, payload, (error) => {
          debugLogger.warn(
            `Failed to emit swarm_updated notification [${this.session.sessionId}]:`,
            error,
          );
        });
      },
      onApprovalRequest: (event) => {
        void this.#requestApproval(event);
      },
      onCoordinatorWake: (event) => {
        void this.#enqueueWake(event);
      },
    });
  }

  async #enqueueWake(event: SwarmCoordinatorWakeEvent): Promise<void> {
    if (this.hooks.isDisposed()) return;
    if (coalescePendingSwarmWake(this.hooks.getQueue(), event)) {
      this.hooks.kickDrain();
      return;
    }
    const inflight = this.inflightWakes.get(event.swarmId);
    if (inflight) {
      this.inflightWakes.set(
        event.swarmId,
        mergeSwarmWakeEvents(inflight, event),
      );
      return;
    }
    this.inflightWakes.set(event.swarmId, event);
    try {
      const built = buildSwarmWakeNotification(event);
      const { swarmWake, ...queueItem } = built;
      const result =
        await this.session.enqueueBackgroundNotification(queueItem);
      const latest = this.inflightWakes.get(event.swarmId) ?? event;
      const currentQueue = this.hooks.getQueue();
      if (result.accepted) {
        const queued = currentQueue.find(
          (entry) => entry.taskId === queueItem.taskId,
        );
        if (queued) {
          queued.swarmWake = swarmWake;
          if (latest !== event) {
            coalescePendingSwarmWake(currentQueue, latest);
          }
        }
        return;
      }
      if (
        !this.hooks.isDisposed() &&
        !this.session.getConfig().getChatRecordingService()
      ) {
        if (!coalescePendingSwarmWake(currentQueue, latest)) {
          this.hooks.enqueueLocal(buildSwarmWakeNotification(latest));
        }
      }
    } finally {
      this.inflightWakes.delete(event.swarmId);
    }
  }

  async #requestApproval(event: SwarmApprovalRequestEvent): Promise<void> {
    if (this.hooks.isDisposed()) {
      await Promise.resolve(event.respond(ToolConfirmationOutcome.Cancel));
      return;
    }
    await routeSwarmApprovalRequest(event, {
      sessionId: this.session.sessionId,
      configSessionId: this.session.getConfig().getSessionId(),
      signal: this.approvalAbortController.signal,
      resolveToolMetadata: (toolName, rawArgs) =>
        this.hooks.toolCallEmitter.resolveToolMetadata(toolName, rawArgs),
      toPermissionOptions,
      buildPermissionRequestContent,
      resolvePermissionOutcome,
      requestPermissionQueued: this.hooks.requestPermission,
      finishApprovalToolCall: this.hooks.finishApproval,
      logError: (message, error) => debugLogger.error(message, error),
    });
  }
}
