import type {
  JavaAgentEvent,
  JavaAgentItem,
} from './java-managed-agent-client';
import type {
  ManagedAgentSessionEvent,
  ManagedAgentSessionEventType,
} from './managed-agent-provider';

export function projectJavaAgentEvent(
  event: JavaAgentEvent,
): ManagedAgentSessionEvent | undefined {
  const type = eventType(event.type, event.data);
  if (!type) return undefined;
  return {
    id: event.sequence,
    at: event.createdAt,
    type,
    sessionId: event.sessionId,
    turnId: event.turnId ?? '',
    data: normalizeData(type, {
      ...event.data,
      ...(event.itemId ? { itemId: event.itemId } : {}),
      ...(event.contentPartId ? { contentPartId: event.contentPartId } : {}),
    }),
  };
}

export function projectJavaAgentItem(
  item: JavaAgentItem,
): ManagedAgentSessionEvent[] {
  if (item.type === 'user_shell') {
    return [
      projectedItemEvent(item, item.firstSequence, 'user_shell', {
        ...item.attributes,
        itemId: item.itemId,
      }),
    ];
  }
  if (item.type === 'context_compaction') {
    return [
      projectedItemEvent(item, item.firstSequence, 'context_compacted', {
        ...item.attributes,
        itemId: item.itemId,
      }),
    ];
  }
  if (item.type === 'message' && item.role === 'user') {
    return [
      projectedItemEvent(item, item.firstSequence, 'accepted', {
        itemId: item.itemId,
        prompt: Array.isArray(item.attributes?.['inputAttachments'])
          ? item.attributes['inputAttachments']
          : item.content
              .filter((part) => part.type === 'input_text')
              .map((part) => ({ type: 'text', text: part.text })),
      }),
    ];
  }
  if (item.type === 'message' && item.role === 'assistant') {
    return item.content
      .filter(
        (part) => part.type === 'output_text' || part.type === 'reasoning',
      )
      .map((part) =>
        projectedItemEvent(
          item,
          part.firstSequence,
          part.type === 'reasoning' ? 'assistant_thought' : 'assistant_delta',
          {
            itemId: item.itemId,
            ...(part.partId ? { contentPartId: part.partId } : {}),
            text: part.text,
          },
        ),
      );
  }
  if (item.type === 'tool_call') {
    // The raw hint arbitrates only while the canonical status stays
    // in_progress: the store canonicalizes unknown statuses to in_progress
    // while keeping the raw value in attributes.status, so an approval-gated
    // tool replays as requested, not already running. Once settleTurnItems
    // rewrites item_status (never attributes_json) the canonical value is
    // authoritative — a tool still pending when its Turn ended must replay
    // as completed.
    const rawStatus = item.attributes?.['status'];
    const kind = item.attributes?.['kind'];
    const waitOnly =
      kind === 'tool_call_update' &&
      (rawStatus === 'queued' || rawStatus === 'pending');
    const status =
      item.status === 'in_progress' && typeof rawStatus === 'string'
        ? rawStatus
        : item.status;
    const type =
      waitOnly && item.status !== 'in_progress'
        ? 'workspace_wait_ended'
        : toolEventType(status, kind);
    return [
      projectedItemEvent(
        item,
        type === 'workspace_wait' || type === 'workspace_wait_ended'
          ? item.lastSequence
          : item.firstSequence,
        type,
        normalizeData(type, {
          ...item.attributes,
          itemId: item.itemId,
          status:
            type === 'workspace_wait' || type === 'workspace_wait_ended'
              ? rawStatus
              : item.status,
        }),
      ),
    ];
  }
  return [];
}

function projectedItemEvent(
  item: JavaAgentItem,
  id: number,
  type: ManagedAgentSessionEventType,
  data: Record<string, unknown>,
): ManagedAgentSessionEvent {
  return {
    id,
    at: item.createdAt,
    type,
    sessionId: item.sessionId,
    turnId: item.turnId,
    data,
    assembledFromItem: true,
  };
}

function eventType(
  type: string,
  data: Record<string, unknown> | undefined,
): ManagedAgentSessionEventType | undefined {
  switch (type) {
    case 'user_shell.completed':
      return 'user_shell';
    case 'context.compacted':
      return 'context_compacted';
    case 'turn.accepted':
    case 'item.input.added':
      return 'accepted';
    case 'environment.provisioning':
      return 'runtime_starting';
    case 'environment.ready':
      return 'runtime_ready';
    case 'environment.failed':
      return 'runtime_failed';
    case 'turn.started':
      return 'agent_started';
    case 'item.output_text.delta':
      return 'assistant_delta';
    case 'item.reasoning.delta':
      return 'assistant_thought';
    case 'item.tool_call.updated':
      return toolEventType(data?.['status'], data?.['kind']);
    case 'item.tool_result.updated':
      return 'tool_result_updated';
    case 'turn.completed':
      return 'completed';
    case 'turn.failed':
      return 'failed';
    case 'turn.cancel.requested':
      return 'cancelling';
    case 'turn.cancelled':
      return 'cancelled';
    case 'stream.reconciled':
      return 'stream_gap';
    case 'action.updated':
      return 'action_updated';
    case 'artifact.created':
    case 'artifact.updated':
    case 'artifact.removed':
      return 'artifact_changed';
    case 'session.context.changed':
    case 'session.approval.changed':
    case 'session.updated':
    case 'turn.recovery_blocked':
      return 'context_changed';
    default:
      return undefined;
  }
}

function toolEventType(
  value: unknown,
  kind: unknown,
): ManagedAgentSessionEventType {
  if (kind === 'tool_call_update') {
    if (value === 'queued') return 'workspace_wait';
    if (value === 'pending') return 'workspace_wait_ended';
  }
  const status = typeof value === 'string' ? value.toLowerCase() : '';
  if (['completed', 'failed', 'cancelled', 'success'].includes(status)) {
    return 'tool_completed';
  }
  if (['pending', 'requested', 'queued'].includes(status)) {
    return 'tool_requested';
  }
  return 'tool_started';
}

function normalizeData(
  type: ManagedAgentSessionEventType,
  data: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const value = data ?? {};
  if (
    [
      'tool_requested',
      'tool_started',
      'tool_completed',
      'tool_result_updated',
    ].includes(type)
  ) {
    const toolCallId = value['toolCallId'] ?? value['callId'];
    return {
      ...value,
      toolCallId:
        typeof toolCallId === 'string' ? toolCallId.trim() : toolCallId,
      toolName: value['toolName'] ?? value['name'],
      failed:
        value['failed'] === true ||
        ['failed', 'cancelled'].includes(String(value['status']).toLowerCase()),
      cancelled: String(value['status']).toLowerCase() === 'cancelled',
    };
  }
  if (type !== 'accepted') return value;
  const input = Array.isArray(value['input']) ? value['input'] : [];
  return { ...value, prompt: input };
}
