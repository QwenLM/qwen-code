import { isTodoWriteToolName } from '../../utils/todos';
import type { ACPToolCall, Message } from '../../adapters/types';
import type { ManagedAgentSessionEvent } from './managed-agent-provider';
import type { ManagedToolResult } from './managed-tool-result-types';

type ManagedEventEpoch = object;

// The token identifies an append chain without retaining any predecessor
// array. WeakMap entries disappear with the arrays held by session state.
const managedEventEpochs = new WeakMap<
  readonly ManagedAgentSessionEvent[],
  ManagedEventEpoch
>();

function newManagedEventEpoch(): ManagedEventEpoch {
  return {};
}

function carryManagedEventEpoch(
  current: readonly ManagedAgentSessionEvent[],
): ManagedEventEpoch {
  const epoch = managedEventEpochs.get(current);
  if (epoch !== undefined) {
    managedEventEpochs.delete(current);
    return epoch;
  }
  return newManagedEventEpoch();
}

// `current` must already be ascending and deduplicated by id (stream state
// and transcript pages are); the append path checks only that `incoming`
// extends it, so a disordered first argument stays disordered.
export function mergeManagedEvents(
  current: readonly ManagedAgentSessionEvent[],
  incoming: readonly ManagedAgentSessionEvent[],
  itemPages = false,
): ManagedAgentSessionEvent[] {
  // An empty input cannot ride the ascending check: strictlyAscendingIds
  // loops from index 1, and the fast path dereferences incoming[0].
  if (incoming.length === 0) {
    const merged = [...current];
    managedEventEpochs.set(merged, carryManagedEventEpoch(current));
    return merged;
  }
  if (
    strictlyAscendingIds(incoming) &&
    (current.length === 0 || current[current.length - 1]!.id < incoming[0]!.id)
  ) {
    const merged = [...current, ...incoming];
    managedEventEpochs.set(merged, carryManagedEventEpoch(current));
    return merged;
  }
  const encoder = itemPages ? new TextEncoder() : undefined;
  const merged = [
    ...new Map(
      [...current, ...incoming].map((event) => [
        itemPages
          ? `${event.id}:${String(record(event.data)['itemId'] ?? '')}`
          : event.id,
        event,
      ]),
    ).values(),
  ].sort((a, b) => {
    const sequence = a.id - b.id;
    if (sequence || !encoder) return sequence;
    // SQL orders opaque identities by UTF-8 bytes, rather than locale.
    const left = encoder.encode(String(record(a.data)['itemId'] ?? ''));
    const right = encoder.encode(String(record(b.data)['itemId'] ?? ''));
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const difference = left[index]! - right[index]!;
      if (difference) return difference;
    }
    return left.length - right.length;
  });
  managedEventEpochs.set(merged, newManagedEventEpoch());
  return merged;
}

function strictlyAscendingIds(
  events: readonly ManagedAgentSessionEvent[],
): boolean {
  for (let index = 1; index < events.length; index++)
    if (events[index - 1]!.id >= events[index]!.id) return false;
  return true;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function appendRecordId(
  ids: string[] | undefined,
  id: string | undefined,
): string[] | undefined {
  if (!id) return ids;
  if (!ids || ids.length === 0) return [id];
  return ids.includes(id) ? ids : [...ids, id];
}

function structuredToolOutput(
  data: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const snapshot = data['todoSnapshot'];
  if (typeof snapshot !== 'string') return undefined;
  try {
    const todos: unknown = JSON.parse(snapshot);
    return Array.isArray(todos) ? { todos } : undefined;
  } catch {
    return undefined;
  }
}

function hasTodoSnapshot(value: unknown): boolean {
  return Array.isArray(record(value)['todos']);
}

export function turnTokenUsage(
  value: unknown,
): Extract<Message, { role: 'assistant' }>['usage'] {
  const usage = record(value);
  const inputTokens = usage['inputTokens'];
  const outputTokens = usage['outputTokens'];
  const cachedTokens = usage['cachedReadTokens'];
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number')
    return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(typeof cachedTokens === 'number' ? { cachedTokens } : {}),
  };
}

function lastReplyIndex(
  messages: readonly Message[],
  turnPrefix: string,
): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const { id, role } = messages[index]!;
    if (role === 'assistant' && id.startsWith(turnPrefix)) return index;
  }
  return undefined;
}

// Only these Turn-bearing types may settle a Turn boundary. Control-plane
// re-broadcasts (runtime_*, stream_gap, cancelling) must never settle: a
// stale-Turn runtime_failed landing mid-stream would otherwise split one
// answer into two bubbles, the first frozen mid-stream.
const BOUNDARY_SETTLE_TYPES = new Set([
  'accepted',
  'assistant_delta',
  'assistant_thought',
  'agent_started',
  'tool_requested',
  'tool_started',
  'tool_completed',
  'completed',
  'failed',
  'cancelled',
]);

export function latestManagedTurnFailure(
  events: readonly ManagedAgentSessionEvent[],
  turnId: string | undefined,
) {
  let latestTurnId: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (!BOUNDARY_SETTLE_TYPES.has(event.type)) continue;
    latestTurnId ??= event.turnId;
    if (event.turnId !== latestTurnId) return undefined;
    // A later terminal state of the latest turn wins over an earlier failure.
    if (event.type === 'completed' || event.type === 'cancelled')
      return undefined;
    if (event.type !== 'failed') continue;
    if (turnId !== undefined && event.turnId !== turnId) return undefined;
    const data = record(event.data);
    return {
      code: nonEmptyString(data['code']),
      errorKind: nonEmptyString(data['errorKind']),
    };
  }
  return undefined;
}

interface ManagedMessageProjectionState {
  messages: Message[];
  toolIndexByKey: Map<string, number>;
  // Tools currently pending/in_progress or carrying a runtimeFailed booking,
  // so terminal Turn events only touch tools that can actually change.
  openToolKeys: Set<string>;
  // Tools the non-fatal runtime_failed diagnostic failed, keyed by tool key
  // to their Turn, so a later same-Turn cancellation can re-mark them: their
  // status has already flipped to failed by then, which the terminal-event
  // loop alone skips. An authoritative result or completion retires the
  // booking.
  runtimeFailed: Map<string, string>;
  // Indices of assistant/thinking messages with isStreaming === true.
  streamingIndices: Set<number>;
  textMessageIndex: number | undefined;
  textMessagePartMixed: boolean;
  currentTurnId?: string;
}

function createManagedMessageProjectionState(): ManagedMessageProjectionState {
  return {
    messages: [],
    toolIndexByKey: new Map(),
    openToolKeys: new Set(),
    runtimeFailed: new Map(),
    streamingIndices: new Set(),
    textMessageIndex: undefined,
    textMessagePartMixed: false,
    currentTurnId: undefined,
  };
}

function shiftIndicesFrom(indices: Set<number>, insertAt: number): void {
  const shifted: number[] = [];
  for (const index of indices) {
    if (index >= insertAt) {
      indices.delete(index);
      shifted.push(index + 1);
    }
  }
  for (const index of shifted) {
    indices.add(index);
  }
}

function appendManagedEvents(
  state: ManagedMessageProjectionState,
  events: readonly ManagedAgentSessionEvent[],
  truncatedLabel: string,
): void {
  const { toolIndexByKey, openToolKeys, runtimeFailed, streamingIndices } =
    state;
  let { messages, textMessageIndex, textMessagePartMixed, currentTurnId } =
    state;
  // Copy-on-write per batch: previously published Message / tools / ACPToolCall
  // objects stay untouched (===) across appends, while messages created or
  // cloned within this batch are mutated in place without repeated cloning.
  let arrayCloned = false;
  const dirtyMessageIndices = new Set<number>();

  const ensureMutableArray = () => {
    if (!arrayCloned) {
      messages = messages.slice();
      arrayCloned = true;
    }
  };
  const ensureMutableMessage = (index: number): Message => {
    if (dirtyMessageIndices.has(index)) {
      return messages[index]!;
    }
    ensureMutableArray();
    const existing = messages[index]!;
    const cloned: Message =
      existing.role === 'tool_group'
        ? { ...existing, tools: existing.tools.map((tool) => ({ ...tool })) }
        : { ...existing };
    messages[index] = cloned;
    dirtyMessageIndices.add(index);
    return cloned;
  };
  const pushMessage = (message: Message): number => {
    ensureMutableArray();
    const index = messages.length;
    messages.push(message);
    dirtyMessageIndices.add(index);
    return index;
  };
  const insertMessageAt = (insertAt: number, message: Message): void => {
    ensureMutableArray();
    messages.splice(insertAt, 0, message);
    shiftIndicesFrom(dirtyMessageIndices, insertAt);
    dirtyMessageIndices.add(insertAt);
    shiftIndicesFrom(streamingIndices, insertAt);
    if (textMessageIndex !== undefined && textMessageIndex >= insertAt) {
      textMessageIndex += 1;
    }
    for (const [toolKey, index] of toolIndexByKey) {
      if (index >= insertAt) {
        toolIndexByKey.set(toolKey, index + 1);
      }
    }
  };
  const stopStreaming = () => {
    for (const index of streamingIndices) {
      const current = messages[index];
      if (
        current &&
        (current.role === 'assistant' || current.role === 'thinking') &&
        current.isStreaming
      ) {
        (
          ensureMutableMessage(index) as Extract<
            Message,
            { role: 'assistant' | 'thinking' }
          >
        ).isStreaming = false;
      }
    }
    streamingIndices.clear();
  };
  const settle = () => {
    stopStreaming();
    textMessageIndex = undefined;
    textMessagePartMixed = false;
  };
  for (const event of events) {
    // Approval and deliverable updates carry no Turn transcript row, so they
    // must not settle or split the Turn being streamed.
    if (
      event.type === 'action_updated' ||
      event.type === 'artifact_changed' ||
      event.type === 'context_changed'
    )
      continue;
    if (
      BOUNDARY_SETTLE_TYPES.has(event.type) &&
      event.turnId !== currentTurnId
    ) {
      settle();
      currentTurnId = event.turnId;
    }
    const data = record(event.data);
    const id = `managed:${event.sessionId}:${event.turnId}:${event.id}`;
    if (event.type === 'user_shell') {
      if (
        typeof data['command'] === 'string' &&
        typeof data['output'] === 'string' &&
        typeof data['exitCode'] === 'number'
      ) {
        const timedOut = data['timedOut'] === true;
        const aborted = data['aborted'] === true;
        const exitCode = data['exitCode'];
        const executionId =
          typeof data['executionId'] === 'string'
            ? data['executionId']
            : typeof data['id'] === 'string'
              ? data['id']
              : undefined;
        pushMessage({
          id,
          role: 'user_shell',
          command: data['command'],
          output: data['output'],
          status: timedOut
            ? 'timed_out'
            : aborted
              ? 'aborted'
              : exitCode === 0
                ? 'completed'
                : 'failed',
          exitCode,
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
          ...(data['truncated'] === true ? { truncated: true } : {}),
          ...(executionId !== undefined ? { executionId } : {}),
        });
      }
      continue;
    }
    if (event.type === 'accepted') {
      const prompt = Array.isArray(data['prompt']) ? data['prompt'] : [];
      const images = prompt.flatMap((value: unknown) => {
        const block = record(value);
        return block['type'] === 'image' &&
          typeof block['data'] === 'string' &&
          typeof block['mimeType'] === 'string'
          ? [{ data: block['data'], mimeType: block['mimeType'] }]
          : [];
      });
      const files = prompt.flatMap((value: unknown) => {
        const block = record(value);
        const resource = record(block['resource']);
        if (
          block['type'] !== 'resource' ||
          typeof resource['uri'] !== 'string' ||
          !resource['uri'].startsWith('managed-input:///') ||
          typeof resource['text'] !== 'string' ||
          typeof resource['mimeType'] !== 'string'
        )
          return [];
        try {
          return [
            {
              name: decodeURIComponent(
                resource['uri'].slice('managed-input:///'.length),
              ),
              text: resource['text'],
              mimeType: resource['mimeType'],
            },
          ];
        } catch {
          return [];
        }
      });
      const itemId = nonEmptyString(data['itemId']);
      pushMessage({
        id,
        role: 'user',
        ...(event.turnId ? { promptId: event.turnId } : {}),
        ...(itemId ? { sourceRecordIds: [itemId] } : {}),
        content: prompt
          .map((block: unknown) => record(block)['text'])
          .filter((text): text is string => typeof text === 'string')
          .join('\n'),
        timestamp: event.at,
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {}),
      });
      settle();
    } else if (
      event.type === 'assistant_delta' ||
      event.type === 'assistant_thought'
    ) {
      const role = event.type === 'assistant_delta' ? 'assistant' : 'thinking';
      const text = typeof data['text'] === 'string' ? data['text'] : '';
      const itemId = nonEmptyString(data['itemId']);
      const partId = nonEmptyString(data['contentPartId']);
      const currentText =
        textMessageIndex !== undefined
          ? (messages[textMessageIndex] as Extract<
              Message,
              { role: 'assistant' | 'thinking' }
            >)
          : undefined;
      if (!currentText || currentText.role !== role) {
        if (currentText && currentText.isStreaming) {
          (
            ensureMutableMessage(textMessageIndex!) as Extract<
              Message,
              { role: 'assistant' | 'thinking' }
            >
          ).isStreaming = false;
          streamingIndices.delete(textMessageIndex!);
        }
        const message: Extract<Message, { role: 'assistant' | 'thinking' }> = {
          id,
          role,
          ...(itemId ? { sourceRecordIds: [itemId] } : {}),
          ...(partId ? { segmentId: partId } : {}),
          content: text,
          isStreaming: true,
          timestamp: event.at,
        };
        textMessageIndex = pushMessage(message);
        textMessagePartMixed = false;
        streamingIndices.add(textMessageIndex);
      } else {
        const nextRecords = appendRecordId(currentText.sourceRecordIds, itemId);
        const recordsChanged = nextRecords !== currentText.sourceRecordIds;
        let nextSegmentId = currentText.segmentId;
        let segmentChanged = false;
        if (partId) {
          if (currentText.segmentId === undefined && !textMessagePartMixed) {
            nextSegmentId = partId;
            segmentChanged = true;
          } else if (currentText.segmentId !== partId) {
            nextSegmentId = undefined;
            segmentChanged = currentText.segmentId !== undefined;
            textMessagePartMixed = true;
          }
        }
        if (
          text.length > 0 ||
          !currentText.isStreaming ||
          recordsChanged ||
          segmentChanged
        ) {
          const mutableText = ensureMutableMessage(
            textMessageIndex!,
          ) as Extract<Message, { role: 'assistant' | 'thinking' }>;
          if (recordsChanged && nextRecords) {
            mutableText.sourceRecordIds = nextRecords;
          }
          if (segmentChanged) {
            mutableText.segmentId = nextSegmentId;
          }
          mutableText.content += text;
          // A runtime_failed only stopped the spinner: a Turn that keeps
          // streaming after it must show as live again.
          mutableText.isStreaming = true;
          streamingIndices.add(textMessageIndex!);
        }
      }
    } else if (event.type === 'agent_started') {
      settle();
      // Only a Turn that no user message started names its source.
      const startedBy = nonEmptyString(data['source']);
      if (startedBy) {
        pushMessage({
          id,
          role: 'system',
          variant: 'info',
          source: 'background_notification_turn_started',
          content: startedBy,
          data: { startedBy },
          timestamp: event.at,
        });
      }
    } else if (
      event.type === 'tool_requested' ||
      event.type === 'tool_started' ||
      event.type === 'tool_completed' ||
      event.type === 'tool_result_updated'
    ) {
      if (event.type !== 'tool_result_updated') settle();
      const callId = data['toolCallId'];
      const itemId = data['itemId'];
      if (typeof itemId !== 'string' || !itemId) continue;
      const key = `${event.turnId}:${itemId}`;
      let toolMsgIndex = toolIndexByKey.get(key);
      const result = readResult(data['result'], event);
      if (toolMsgIndex === undefined) {
        if (event.turnId === currentTurnId) settle();
        const toolName =
          typeof data['toolName'] === 'string'
            ? data['toolName']
            : typeof data['title'] === 'string'
              ? data['title']
              : undefined;
        const tool: ACPToolCall = {
          callId: key,
          toolName: toolName ?? (result ? 'run_shell_command' : itemId),
          status: 'pending',
          sourceRecordIds: [itemId],
        };
        const message: Message = {
          id,
          role: 'tool_group',
          sourceRecordIds: [itemId],
          tools: [tool],
          timestamp: event.at,
        };
        let previous = -1;
        if (event.type === 'tool_result_updated') {
          for (let index = messages.length - 1; index >= 0; index--) {
            if (
              messages[index]!.id.startsWith(
                `managed:${event.sessionId}:${event.turnId}:`,
              )
            ) {
              previous = index;
              break;
            }
          }
        }
        if (previous >= 0) {
          toolMsgIndex = previous + 1;
          insertMessageAt(toolMsgIndex, message);
        } else {
          toolMsgIndex = pushMessage(message);
        }
        toolIndexByKey.set(key, toolMsgIndex);
        openToolKeys.add(key);
      }
      const msgIndex = toolMsgIndex;
      const readTool = () =>
        (messages[msgIndex] as Extract<Message, { role: 'tool_group' }>)
          .tools[0]!;
      const writeTool = () =>
        (
          ensureMutableMessage(msgIndex) as Extract<
            Message,
            { role: 'tool_group' }
          >
        ).tools[0]!;
      if (typeof callId === 'string') {
        const trimmedCallId = callId.trim();
        if (readTool().toolCallId !== trimmedCallId) {
          writeTool().toolCallId = trimmedCallId;
        }
      }
      if (Number.isSafeInteger(data['sourceSequence'])) {
        const revision = Number(data['sourceSequence']);
        const existing = readTool();
        if (
          isTodoWriteToolName(existing.toolName) &&
          existing.toolDetailsRevision !== undefined &&
          revision <= existing.toolDetailsRevision
        )
          continue;
        if (existing.toolDetailsRevision !== revision) {
          writeTool().toolDetailsRevision = revision;
        }
      }
      if (
        typeof data['toolName'] === 'string' &&
        readTool().toolName !== data['toolName']
      ) {
        writeTool().toolName = data['toolName'];
      }
      // The Harness titles each call itself; the approval card shows it as
      // the description, so keep it instead of dropping it on the floor.
      if (
        typeof data['title'] === 'string' &&
        readTool().title !== data['title']
      ) {
        writeTool().title = data['title'];
      }
      if (
        typeof data['titleIsMachine'] === 'boolean' &&
        readTool().titleIsMachine !== data['titleIsMachine']
      ) {
        writeTool().titleIsMachine = data['titleIsMachine'];
      }
      if (data['input'] !== undefined) {
        const input =
          typeof data['input'] === 'string' && data['truncated'] === true
            ? `${data['input']}\n${truncatedLabel}`
            : data['input'];
        let args = record(input);
        if (Object.keys(args).length === 0) args = { input };
        writeTool().args = args;
      }
      const structuredOutput = isTodoWriteToolName(readTool().toolName)
        ? structuredToolOutput(data)
        : undefined;
      if (result) {
        const existing = readTool();
        if (
          existing.toolResult &&
          result.projection_revision <= existing.toolResult.projection_revision
        )
          continue;
        const tool = writeTool();
        tool.toolResult = result;
        tool.status =
          result.execution_status === 'success' ? 'completed' : 'failed';
        tool.wasCancelled = result.execution_status === 'cancelled';
        if (
          typeof result.preview?.text === 'string' &&
          tool.rawOutput === undefined
        ) {
          tool.rawOutput =
            result.preview.text +
            (result.preview.truncated === true ? `\n${truncatedLabel}` : '');
        }
        // An authoritative result stays authoritative: it supersedes the
        // diagnostic floor, and the booking retires so a later terminal
        // event can neither move the end nor re-mark the tool.
        if (runtimeFailed.has(key)) tool.endTime = event.at;
        else tool.endTime ??= event.at;
        runtimeFailed.delete(key);
        openToolKeys.delete(key);
      }
      if (readTool().toolResult) {
        if (
          event.type === 'tool_completed' &&
          typeof data['output'] === 'string'
        ) {
          const output =
            data['output'] +
            (data['truncated'] === true ? `\n${truncatedLabel}` : '');
          const existing = readTool();
          if (
            !hasTodoSnapshot(existing.rawOutput) &&
            (data['truncated'] !== true ||
              typeof existing.rawOutput !== 'string' ||
              output.length > existing.rawOutput.length) &&
            existing.rawOutput !== output
          ) {
            writeTool().rawOutput = output;
          }
        }
        if (structuredOutput !== undefined) {
          writeTool().rawOutput = structuredOutput;
        }
        continue;
      }
      if (event.type === 'tool_started') {
        const existing = readTool();
        const clearEnd =
          runtimeFailed.has(key) && existing.endTime !== undefined;
        if (
          existing.status !== 'in_progress' ||
          existing.startTime === undefined ||
          clearEnd
        ) {
          const tool = writeTool();
          tool.status = 'in_progress';
          tool.startTime ??= event.at;
          // A resumed tool outgrows the diagnostic's floor: the end is open
          // again, while the booking survives so the Turn's terminal event
          // can still re-stamp it.
          if (runtimeFailed.has(key)) tool.endTime = undefined;
        }
        openToolKeys.add(key);
      }
      if (event.type === 'tool_completed') {
        const tool = writeTool();
        tool.status = data['failed'] === true ? 'failed' : 'completed';
        tool.wasCancelled = data['cancelled'] === true;
        tool.endTime = event.at;
        runtimeFailed.delete(key);
        openToolKeys.delete(key);
        if (
          typeof data['output'] === 'string' &&
          !hasTodoSnapshot(tool.rawOutput)
        ) {
          tool.rawOutput =
            data['output'] +
            (data['truncated'] === true ? `\n${truncatedLabel}` : '');
        }
        if (structuredOutput !== undefined) tool.rawOutput = structuredOutput;
      }
    } else if (
      event.type === 'completed' ||
      event.type === 'failed' ||
      event.type === 'cancelled' ||
      // A runtime failure belongs to exactly one Turn: only for the Turn
      // being streamed does it settle — otherwise the tail and pending
      // tools render forever, while a stale-Turn failure must not disturb
      // the live one.
      (event.type === 'runtime_failed' && event.turnId === currentTurnId)
    ) {
      const turnPrefix = `managed:${event.sessionId}:${event.turnId}:`;
      const replyIndex = lastReplyIndex(messages, turnPrefix);
      if (replyIndex !== undefined) {
        const usage = turnTokenUsage(data['usage']);
        if (usage) Object.assign(ensureMutableMessage(replyIndex), { usage });
        if (
          (event.type === 'completed' || event.type === 'cancelled') &&
          messages[replyIndex]!.timestamp !== event.at
        ) {
          // Snapshot text parts share the Item's creation time; the shared
          // transcript measures a settled Turn through its final assistant.
          ensureMutableMessage(replyIndex).timestamp = event.at;
        }
      }
      // environment.failed is a non-fatal diagnostic and the Turn keeps
      // streaming: dropping the continuation handle would split one answer
      // into two bubbles, so only stop the spinner (and fail pending tools).
      if (event.type === 'runtime_failed') stopStreaming();
      else settle();
      for (const toolKey of openToolKeys) {
        const index = toolIndexByKey.get(toolKey);
        if (index === undefined) continue;
        const currentTool = (
          messages[index] as Extract<Message, { role: 'tool_group' }>
        ).tools[0]!;
        const updateDiagnostic =
          event.type !== 'runtime_failed' &&
          runtimeFailed.get(toolKey) === event.turnId;
        const failOpen =
          currentTool.status === 'pending' ||
          currentTool.status === 'in_progress';
        if (!updateDiagnostic && !failOpen) continue;
        const tool = (
          ensureMutableMessage(index) as Extract<
            Message,
            { role: 'tool_group' }
          >
        ).tools[0]!;
        if (updateDiagnostic) {
          if (event.type === 'cancelled' && tool.status === 'failed')
            tool.wasCancelled = true;
          // The Turn's terminal event ends a diagnostic-failed tool; a
          // result-supplied end cannot occur here because the result and
          // completion paths retire the booking when they land.
          tool.endTime = event.at;
        }
        if (failOpen) {
          tool.status = 'failed';
          // The diagnostic's Turn may still run the tool to completion:
          // the diagnostic only floors the end, which a result, a
          // completion or the Turn's terminal event otherwise moves.
          if (event.type === 'runtime_failed') {
            runtimeFailed.set(toolKey, event.turnId);
            tool.endTime = event.at;
          } else {
            tool.wasCancelled = event.type === 'cancelled';
            tool.endTime = event.at;
          }
        }
        if (
          tool.status !== 'pending' &&
          tool.status !== 'in_progress' &&
          !runtimeFailed.has(toolKey)
        ) {
          openToolKeys.delete(toolKey);
        }
      }
      if (event.type === 'failed' && typeof data['message'] === 'string') {
        const errorKind =
          typeof data['errorKind'] === 'string'
            ? data['errorKind']
            : typeof data['code'] === 'string'
              ? data['code']
              : undefined;
        const loopType =
          typeof data['loopType'] === 'string' ? data['loopType'] : undefined;
        const loopReason =
          typeof data['loopReason'] === 'string'
            ? data['loopReason']
            : undefined;
        const loop =
          loopType || loopReason
            ? {
                ...(loopType ? { loopType } : {}),
                ...(loopReason ? { loopReason } : {}),
                ...(typeof data['toolCallCount'] === 'number'
                  ? { toolCallCount: data['toolCallCount'] }
                  : {}),
                ...(typeof data['toolCallLimit'] === 'number'
                  ? { toolCallLimit: data['toolCallLimit'] }
                  : {}),
                ...(typeof data['toolCallSummary'] === 'string'
                  ? { toolCallSummary: data['toolCallSummary'] }
                  : {}),
              }
            : undefined;
        pushMessage({
          id,
          role: 'system',
          variant: 'error',
          source: 'turn_error',
          content: data['message'],
          ...(errorKind || loop
            ? {
                data: {
                  ...(errorKind ? { errorKind } : {}),
                  ...(loop ? { loop } : {}),
                },
              }
            : {}),
          timestamp: event.at,
        });
      }
      if (event.type === 'cancelled' && replyIndex === undefined) {
        // With no reply to time, the shared cancellation row ends the Turn.
        const startedAt = messages.find(
          (message) =>
            message.role === 'user' && message.id.startsWith(turnPrefix),
        )?.timestamp;
        pushMessage({
          id,
          role: 'system',
          variant: 'info',
          source: 'prompt_cancelled',
          content: 'Request cancelled.',
          ...(startedAt === undefined
            ? {}
            : { data: { elapsedMs: event.at - startedAt } }),
          timestamp: event.at,
        });
      }
    }
  }
  state.messages = messages;
  state.textMessageIndex = textMessageIndex;
  state.textMessagePartMixed = textMessagePartMixed;
  state.currentTurnId = currentTurnId;
}

export function managedEventsToMessages(
  events: readonly ManagedAgentSessionEvent[],
  truncatedLabel: string,
): Message[] {
  const state = createManagedMessageProjectionState();
  appendManagedEvents(state, events, truncatedLabel);
  return state.messages;
}

export function createManagedMessageProjector(): (
  events: readonly ManagedAgentSessionEvent[],
  truncatedLabel: string,
) => Message[] {
  let epoch: ManagedEventEpoch | undefined;
  let processedLength = 0;
  let label: string | undefined;
  let state: ManagedMessageProjectionState | undefined;

  return (events, truncatedLabel) => {
    const nextEpoch = managedEventEpochs.get(events);
    const canAppend =
      state !== undefined &&
      nextEpoch !== undefined &&
      nextEpoch === epoch &&
      events.length >= processedLength &&
      truncatedLabel === label;
    if (!canAppend || state === undefined) {
      state = createManagedMessageProjectionState();
      appendManagedEvents(state, events, truncatedLabel);
      epoch = nextEpoch;
      processedLength = events.length;
      label = truncatedLabel;
    } else if (events.length > processedLength) {
      appendManagedEvents(state, events.slice(processedLength), truncatedLabel);
      processedLength = events.length;
    }
    return state.messages;
  };
}

function readResult(
  value: unknown,
  event: ManagedAgentSessionEvent,
): ManagedToolResult | undefined {
  const result = record(value);
  if (
    typeof result['id'] !== 'string' ||
    result['id'].length === 0 ||
    result['session_id'] !== event.sessionId ||
    result['turn_id'] !== event.turnId ||
    typeof result['item_id'] !== 'string' ||
    result['item_id'].length === 0 ||
    result['item_id'] !== record(event.data)['itemId'] ||
    !Number.isSafeInteger(result['projection_revision']) ||
    Number(result['projection_revision']) < 1 ||
    typeof result['execution_status'] !== 'string' ||
    !['success', 'error', 'cancelled', 'not_started'].includes(
      result['execution_status'],
    ) ||
    typeof result['delivery_status'] !== 'string' ||
    !['pending', 'committed', 'blocked'].includes(result['delivery_status']) ||
    !Array.isArray(result['artifacts'])
  )
    return undefined;
  return value as ManagedToolResult;
}
