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
): ToolDetailsLoader {
  return async (callId, signal) => {
    const itemId = callId.slice(callId.lastIndexOf(':') + 1);
    const detail = await reader.get(sessionId, itemId, { clientId, signal });
    const notes: ToolDetailsNote[] = [];
    if (detail.inputStatus === 'too_large') notes.push('input_too_large');
    if (detail.resultStatus === 'unavailable') notes.push('result_unavailable');
    if (detail.mediaOmitted) notes.push('media_omitted');
    return {
      args: detail.input ?? undefined,
      rawOutput:
        detail.shellResult ??
        (detail.output == null
          ? undefined
          : detail.output + (detail.truncated ? `\n${truncatedLabel}` : '')),
      notes,
    };
  };
}
