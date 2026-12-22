import type {
  ToolDetailsLoader,
  ToolDetailsNote,
} from '../messages/tools/ToolDetailsContext';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { decodeChildScopedItemId } from './managed-trajectory-subagents';

export interface ManagedToolDetailsTarget {
  readonly sessionId: string;
  readonly itemId: string;
}

export function managedToolDetailsLoader(
  reader: NonNullable<ManagedAgentProvider['toolDetails']>,
  sessionId: string,
  clientId: string,
  truncatedLabel: string,
  options?: {
    stripTurnPrefix?: boolean;
    resolveTarget?: (callId: string) => ManagedToolDetailsTarget | undefined;
  },
): ToolDetailsLoader {
  const stripTurnPrefix = options?.stripTurnPrefix ?? true;
  const resolveTarget = options?.resolveTarget;
  return async (callId, signal) => {
    const decoded = decodeChildScopedItemId(callId);
    if (!decoded && callId.startsWith('managed-child:')) {
      // Never send a synthetic trajectory ID to the parent session.
      return {};
    }
    const target = decoded ?? resolveTarget?.(callId);
    const targetSessionId = target ? target.sessionId : sessionId;
    const itemId = target
      ? target.itemId
      : stripTurnPrefix
        ? callId.slice(callId.lastIndexOf(':') + 1)
        : callId;
    const detail = await reader.get(targetSessionId, itemId, {
      clientId,
      signal,
    });
    const notes: ToolDetailsNote[] = [];
    if (detail.inputStatus === 'too_large') notes.push('input_too_large');
    if (detail.resultStatus === 'unavailable') notes.push('result_unavailable');
    if (detail.mediaOmitted) notes.push('media_omitted');
    const text = detail.output ?? detail.error;
    return {
      args: detail.input ?? undefined,
      rawOutput:
        detail.shellResult ??
        (text == null
          ? undefined
          : text + (detail.truncated ? `\n${truncatedLabel}` : '')),
      notes,
    };
  };
}
