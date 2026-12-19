import type {
  ToolDetailsLoader,
  ToolDetailsNote,
} from '../messages/tools/ToolDetailsContext';
import type { ManagedAgentProvider } from './managed-agent-provider';

export function managedToolDetailsLoader(
  reader: NonNullable<ManagedAgentProvider['toolDetails']>,
  sessionId: string,
  clientId: string,
  truncatedLabel: string,
  options?: { stripTurnPrefix?: boolean },
): ToolDetailsLoader {
  const stripTurnPrefix = options?.stripTurnPrefix ?? true;
  return async (callId, signal) => {
    const itemId = stripTurnPrefix
      ? callId.slice(callId.lastIndexOf(':') + 1)
      : callId;
    const detail = await reader.get(sessionId, itemId, { clientId, signal });
    const notes: ToolDetailsNote[] = [];
    if (detail.inputStatus === 'too_large') notes.push('input_too_large');
    if (detail.resultStatus === 'unavailable') notes.push('result_unavailable');
    if (detail.mediaOmitted) notes.push('media_omitted');
    const text =
      detail.output && detail.error
        ? `${detail.output}\n${detail.error}`
        : detail.output || detail.error || (detail.output ?? detail.error);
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
