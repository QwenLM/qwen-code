import type {
  DaemonEvent,
  DaemonSessionArtifact,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
} from '@qwen-code/sdk/daemon';
import {
  createDaemonTranscriptState,
  getSessionUpdatePayload,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import type { Message } from '../../adapters/types';
import {
  getArtifactsByTurn,
  getFileChangesByTurn,
} from '../artifacts/turnOutputSelectors';
import type { TurnOutputFileChange } from '../artifacts/TurnOutputs';

export function findReviewChangesByToolCallIds(
  changesByTurn: ReadonlyMap<string, readonly TurnOutputFileChange[]>,
  toolCallIds: readonly string[] | undefined,
): readonly TurnOutputFileChange[] | undefined {
  if (!toolCallIds?.length) return undefined;
  const ids = new Set(toolCallIds);
  return [...changesByTurn.values()].find((changes) =>
    changes.some((change) => ids.has(change.toolCallId)),
  );
}

export function transcriptEventsToMessages(
  events: readonly DaemonEvent[],
): Message[] {
  const state = createDaemonTranscriptState({
    maxBlocks: Math.max(2_000, events.length),
    maxRetainedBytes: Number.POSITIVE_INFINITY,
  });
  return transcriptBlocksToDaemonMessages(
    reduceDaemonTranscriptEvents(
      state,
      events.flatMap((event) => normalizeDaemonEvent(event)),
    ).blocks,
  );
}

export interface ReviewHistoryClient {
  getSessionTranscriptPage(
    sessionId: string,
    opts?: DaemonSessionTranscriptPageOptions,
  ): Promise<DaemonSessionTranscriptPage>;
  listSessionArtifacts(sessionId: string): Promise<{
    artifacts: readonly DaemonSessionArtifact[];
  }>;
}

export interface LoadReviewHistoryInput {
  client: ReviewHistoryClient;
  sourceSessionId: string;
  sourceTurnId?: string;
  sourceToolCallIds?: readonly string[];
  workspaceCwd?: string;
  currentSessionId?: string;
  currentArtifacts: readonly DaemonSessionArtifact[];
  filterChanges: (
    changes: readonly TurnOutputFileChange[],
    sourceSessionId: string,
    workspaceCwd?: string,
  ) => Promise<readonly TurnOutputFileChange[]>;
  unavailableMessage: string;
  isCurrent?: () => boolean;
  maxPages?: number;
}

export interface LoadedReviewHistory {
  changes: readonly TurnOutputFileChange[];
  unfilteredChanges: readonly TurnOutputFileChange[];
}

export async function loadReviewHistoryChanges({
  client,
  sourceSessionId,
  sourceTurnId,
  sourceToolCallIds,
  workspaceCwd,
  currentSessionId,
  currentArtifacts,
  filterChanges,
  unavailableMessage,
  isCurrent = () => true,
  maxPages = 1_000,
}: LoadReviewHistoryInput): Promise<LoadedReviewHistory | undefined> {
  let cursor: string | undefined;
  const events: DaemonEvent[] = [];
  const seenCursors = new Set<string>();
  const targetToolCallIds = new Set(sourceToolCallIds ?? []);
  const stopWhenToolCallsFound = targetToolCallIds.size > 0;
  let pageCount = 0;
  for (;;) {
    if (!isCurrent()) return undefined;
    const page = await client.getSessionTranscriptPage(sourceSessionId, {
      ...(cursor ? { cursor } : { direction: 'backward' }),
      limit: 250,
    });
    if (!isCurrent()) return undefined;
    if (page.partial || page.replayError) {
      throw new Error(unavailableMessage);
    }
    events.unshift(...page.events);
    pageCount += 1;
    for (const event of page.events) {
      if (event.type === 'session_update') {
        const update = getSessionUpdatePayload(event.data);
        const toolCallId = update?.['toolCallId'];
        if (
          update?.['sessionUpdate'] === 'tool_call' &&
          typeof toolCallId === 'string'
        ) {
          targetToolCallIds.delete(toolCallId);
        }
      }
    }
    cursor = page.nextCursor;
    if (
      !page.hasMore ||
      !cursor ||
      (stopWhenToolCallsFound && targetToolCallIds.size === 0)
    ) {
      break;
    }
    if (seenCursors.has(cursor)) {
      throw new Error(unavailableMessage);
    }
    if (pageCount >= maxPages) {
      throw new Error(unavailableMessage);
    }
    seenCursors.add(cursor);
  }
  const sourceMessages = transcriptEventsToMessages(events);
  const sourceArtifacts =
    sourceSessionId === currentSessionId
      ? currentArtifacts
      : ((
          await client
            .listSessionArtifacts(sourceSessionId)
            .catch(() => undefined)
        )?.artifacts ?? []);
  if (!isCurrent()) return undefined;
  const changesByTurn = getFileChangesByTurn(
    sourceMessages,
    getArtifactsByTurn(sourceMessages, sourceArtifacts, workspaceCwd ?? ''),
    workspaceCwd,
  );
  const sourceChanges =
    findReviewChangesByToolCallIds(changesByTurn, sourceToolCallIds) ??
    changesByTurn.get(sourceTurnId ?? '');
  const complete = (sourceToolCallIds ?? []).every((id) =>
    sourceChanges?.some((change) => change.toolCallId === id),
  );
  if (!sourceChanges || !complete) return undefined;
  const changes = await filterChanges(
    sourceChanges,
    sourceSessionId,
    workspaceCwd,
  );
  if (!isCurrent()) return undefined;
  return { changes, unfilteredChanges: sourceChanges };
}
