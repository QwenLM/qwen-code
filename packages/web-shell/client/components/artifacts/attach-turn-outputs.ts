import type {
  TurnOutputFileChange,
  TurnOutputScheduledTask,
} from './TurnOutputs';
import type { WebShellSessionArtifact } from './session-artifact-contract';
import type { DisplayItem } from '../MessageList';
import type { DaemonMessageMeta } from '../../adapters/messageTypes';
import { summaryRunFirstMemberId } from '../summaryRunId';

declare const __QWEN_HTML_EXPORT__: true | undefined;

export function isTurnStartMessage(message: { role: string }): boolean {
  return message.role === 'user' || message.role === 'user_shell';
}

export function attachTurnOutputs(
  items: DisplayItem[],
  isResponding: boolean,
  turnFileChanges?: ReadonlyMap<string, readonly TurnOutputFileChange[]>,
  turnArtifacts?: ReadonlyMap<string, readonly WebShellSessionArtifact[]>,
  turnScheduledTasks?: ReadonlyMap<string, readonly TurnOutputScheduledTask[]>,
): DisplayItem[] {
  // Exported documents only carry transcript blocks, without live turn outputs.
  if (
    typeof __QWEN_HTML_EXPORT__ !== 'undefined' ||
    ((!turnFileChanges || turnFileChanges.size === 0) &&
      (!turnArtifacts || turnArtifacts.size === 0) &&
      (!turnScheduledTasks || turnScheduledTasks.size === 0) &&
      !items.some(
        (item) =>
          item.type === 'message' && item.message.omittedArtifacts?.length,
      ))
  ) {
    return items;
  }

  const result: DisplayItem[] = [];
  const omitted = new Map<
    string,
    NonNullable<DaemonMessageMeta['omittedArtifacts']>[number]
  >();
  let currentTurnId: string | null = null;
  const pushTurnOutputs = (turnId: string | null, isFinalTurn: boolean) => {
    if (isFinalTurn && isResponding) return;
    if (!turnId) return;
    const changes = turnFileChanges?.get(turnId) ?? [];
    const artifacts = turnArtifacts?.get(turnId) ?? [];
    const scheduledTasks = turnScheduledTasks?.get(turnId) ?? [];
    if (
      changes.length === 0 &&
      artifacts.length === 0 &&
      omitted.size === 0 &&
      scheduledTasks.length === 0
    ) {
      return;
    }
    // The card closes the turn's own content, so it belongs above a local recap
    // that trails the turn rather than after it. Status rows are not turn
    // content, and the walk stops at the turn's own last row, so the card can
    // never land inside the turn.
    let insertAt = result.length;
    for (let index = result.length - 1; index >= 0; index -= 1) {
      const item = result[index];
      if (item.type !== 'message' || item.message.role !== 'system') break;
      if (item.message.source === 'recap') insertAt = index;
    }
    result.splice(insertAt, 0, {
      type: 'turn_outputs',
      key: turnId,
      turnId,
      changes,
      artifacts,
      ...(omitted.size ? { omittedArtifacts: [...omitted.values()] } : {}),
      scheduledTasks,
    });
  };

  for (const item of items) {
    if (item.type === 'message' && isTurnStartMessage(item.message)) {
      pushTurnOutputs(currentTurnId, false);
      omitted.clear();
      currentTurnId = item.message.id;
    } else if (!currentTurnId && item.type === 'message') {
      const { id, role } = item.message;
      currentTurnId =
        role === 'tool_group' ? (summaryRunFirstMemberId(id) ?? id) : id;
    } else if (!currentTurnId && item.type === 'parallel_agents') {
      currentTurnId = item.turnId;
    }
    if (item.type === 'message' && item.message.omittedArtifacts) {
      for (const artifact of item.message.omittedArtifacts)
        omitted.set(artifact.artifactId, artifact);
    }
    result.push(item);
  }
  pushTurnOutputs(currentTurnId, true);
  return result;
}
