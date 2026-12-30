/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { useAnimationFrameTranscriptSnapshot } from '../hooks/useAnimationFrameTranscriptBlocks';
import { useMessagesFromBlocks } from '../hooks/useMessages';
import type { getTranslator } from '../i18n';
import {
  filterHiddenModelSwitchSlice,
  getMessageProjectionDelta,
  isModelSwitchMessage,
  type MessageProjectionDelta,
} from '../utils/modelSwitchMessages';
import {
  resolveTodoProjection,
  type TodoProjectionCache,
} from '../utils/todos';
import { TodoContextsProvider } from '../WebShellContexts';
import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';
import type { MessageListHandle } from './MessageList';
import {
  TranscriptViewport,
  type TranscriptViewportProps,
} from './TranscriptViewport';
import { RewindDialog } from './dialogs/RewindDialog';
import { ToolDetailsDrawerScope } from './messages/tools/ToolDetailsDrawer';
import { TurnToolJump } from './TurnToolOverview';

export interface LocalAnchoredMessage {
  anchorAfterId?: string;
  anchorIndex: number;
  message: Message;
}

export interface DisplayMessagesCache {
  readonly sourceMessages: readonly Message[];
  readonly recapMessage: LocalAnchoredMessage | null;
  readonly displayMessages: Message[];
  readonly hiddenCount: number;
  readonly lastHiddenIndex: number;
  readonly recapRawInsertIndex: number;
}

function resolveRecapInsertIndex(
  messages: readonly Message[],
  recapMessage: LocalAnchoredMessage,
): number {
  const anchorIndex = recapMessage.anchorAfterId
    ? messages.findIndex((message) => message.id === recapMessage.anchorAfterId)
    : -1;
  const raw =
    anchorIndex >= 0
      ? anchorIndex + 1
      : Math.min(recapMessage.anchorIndex, messages.length);
  if (!Number.isFinite(raw)) return 0;
  const integer = Math.trunc(raw);
  return integer < 0 ? Math.max(0, messages.length + integer) : integer;
}

function buildDisplayMessagesFull(
  sourceMessages: Message[],
  recapMessage: LocalAnchoredMessage | null,
): DisplayMessagesCache {
  const includeRecap =
    recapMessage !== null && !isModelSwitchMessage(recapMessage.message);
  if (!includeRecap) {
    const { filtered, hiddenCount, lastHiddenIndex } =
      filterHiddenModelSwitchSlice(sourceMessages);
    return {
      sourceMessages,
      recapMessage,
      displayMessages: filtered ?? sourceMessages,
      hiddenCount,
      lastHiddenIndex,
      recapRawInsertIndex: -1,
    };
  }

  const recapRawInsertIndex = resolveRecapInsertIndex(
    sourceMessages,
    recapMessage,
  );
  const displayMessages: Message[] = [];
  const before = filterHiddenModelSwitchSlice(
    sourceMessages,
    0,
    recapRawInsertIndex,
    displayMessages,
  );
  displayMessages.push(recapMessage.message);
  const after = filterHiddenModelSwitchSlice(
    sourceMessages,
    recapRawInsertIndex,
    sourceMessages.length,
    displayMessages,
  );

  return {
    sourceMessages,
    recapMessage,
    displayMessages,
    hiddenCount: before.hiddenCount + after.hiddenCount,
    lastHiddenIndex:
      after.hiddenCount > 0 ? after.lastHiddenIndex : before.lastHiddenIndex,
    recapRawInsertIndex,
  };
}

export function resolveDisplayMessages(
  previous: DisplayMessagesCache | null,
  sourceMessages: Message[],
  recapMessage: LocalAnchoredMessage | null,
  delta?: MessageProjectionDelta,
): DisplayMessagesCache {
  if (
    previous !== null &&
    previous.sourceMessages === sourceMessages &&
    previous.recapMessage === recapMessage
  ) {
    return previous;
  }

  if (
    previous !== null &&
    previous.recapMessage === recapMessage &&
    delta !== undefined &&
    delta.previous === previous.sourceMessages
  ) {
    if (delta.kind === 'replace-one') {
      const { index } = delta;
      if (
        index >= 0 &&
        index < previous.sourceMessages.length &&
        sourceMessages.length === previous.sourceMessages.length &&
        index > previous.lastHiddenIndex
      ) {
        const previousMessage = previous.sourceMessages[index]!;
        const nextMessage = sourceMessages[index]!;
        if (
          previousMessage.id === nextMessage.id &&
          !isModelSwitchMessage(previousMessage) &&
          !isModelSwitchMessage(nextMessage)
        ) {
          if (previous.hiddenCount === 0 && previous.recapRawInsertIndex < 0) {
            return {
              sourceMessages,
              recapMessage,
              displayMessages: sourceMessages,
              hiddenCount: 0,
              lastHiddenIndex: -1,
              recapRawInsertIndex: -1,
            };
          }
          const displayIndex =
            index -
            previous.hiddenCount +
            (previous.recapRawInsertIndex >= 0 &&
            index >= previous.recapRawInsertIndex
              ? 1
              : 0);
          if (
            displayIndex >= 0 &&
            displayIndex < previous.displayMessages.length &&
            previous.displayMessages[displayIndex] === previousMessage
          ) {
            const displayMessages = previous.displayMessages.slice();
            displayMessages[displayIndex] = nextMessage;
            return {
              sourceMessages,
              recapMessage,
              displayMessages,
              hiddenCount: previous.hiddenCount,
              lastHiddenIndex: previous.lastHiddenIndex,
              recapRawInsertIndex: previous.recapRawInsertIndex,
            };
          }
        }
      }
    } else if (
      delta.kind === 'append-tail' &&
      recapMessage === null &&
      delta.appendedStartIndex === previous.sourceMessages.length &&
      sourceMessages.length >= delta.appendedStartIndex
    ) {
      const {
        filtered: filteredTail,
        hiddenCount: appendedHiddenCount,
        lastHiddenIndex: appendedLastHiddenIndex,
      } = filterHiddenModelSwitchSlice(
        sourceMessages,
        delta.appendedStartIndex,
      );
      const nextHiddenCount = previous.hiddenCount + appendedHiddenCount;
      if (nextHiddenCount === 0) {
        return {
          sourceMessages,
          recapMessage,
          displayMessages: sourceMessages,
          hiddenCount: 0,
          lastHiddenIndex: -1,
          recapRawInsertIndex: -1,
        };
      }
      const nextLastHiddenIndex =
        appendedHiddenCount > 0
          ? appendedLastHiddenIndex
          : previous.lastHiddenIndex;
      const tailToAppend =
        filteredTail ?? sourceMessages.slice(delta.appendedStartIndex);
      const displayMessages =
        tailToAppend.length === 0
          ? previous.displayMessages
          : [...previous.displayMessages, ...tailToAppend];
      return {
        sourceMessages,
        recapMessage,
        displayMessages,
        hiddenCount: nextHiddenCount,
        lastHiddenIndex: nextLastHiddenIndex,
        recapRawInsertIndex: -1,
      };
    }
  }

  return buildDisplayMessagesFull(sourceMessages, recapMessage);
}

export function buildDisplayMessages(
  messages: Message[],
  recapMessage: LocalAnchoredMessage | null,
): Message[] {
  return buildDisplayMessagesFull(messages, recapMessage).displayMessages;
}

export type LiveMessageListProps = Omit<
  TranscriptViewportProps,
  'messages' | 'transcriptBlockCount'
> & {
  preview?: ReactNode;
  pendingWelcomeMessage?: Message | null;
  recapMessage: LocalAnchoredMessage | null;
  messagesRef: { current: Message[] };
  onTranscriptChange?: (blocks: readonly DaemonTranscriptBlock[]) => void;
  t: ReturnType<typeof getTranslator>;
};

export const LiveMessageList = memo(
  forwardRef<MessageListHandle, LiveMessageListProps>(function LiveMessageList(
    {
      preview,
      pendingWelcomeMessage,
      recapMessage,
      messagesRef,
      onTranscriptChange,
      t,
      ...props
    },
    ref,
  ) {
    const live = useAnimationFrameTranscriptSnapshot();
    const messages = useMessagesFromBlocks(
      t,
      live.blocks,
      live.blockChangeSummary,
    );

    const displayMessagesCacheRef = useRef<DisplayMessagesCache | null>(null);
    const displayMessagesProjection = useMemo(() => {
      const sourceMessages =
        messages.length === 0 && pendingWelcomeMessage
          ? [pendingWelcomeMessage]
          : messages;
      return resolveDisplayMessages(
        displayMessagesCacheRef.current,
        sourceMessages,
        recapMessage,
        sourceMessages === messages
          ? getMessageProjectionDelta(messages)
          : undefined,
      );
    }, [messages, pendingWelcomeMessage, recapMessage]);
    const displayMessages = displayMessagesProjection.displayMessages;

    const todoProjectionCacheRef = useRef<TodoProjectionCache | null>(null);
    const todoProjection = useMemo(
      () =>
        resolveTodoProjection(
          todoProjectionCacheRef.current,
          messages,
          getMessageProjectionDelta(messages),
        ),
      [messages],
    );
    const { timeline: todoTimeline, details: todoDetails } = todoProjection;

    useLayoutEffect(() => {
      displayMessagesCacheRef.current = displayMessagesProjection;
      todoProjectionCacheRef.current = todoProjection;
      messagesRef.current = messages;
    }, [displayMessagesProjection, messages, messagesRef, todoProjection]);
    useEffect(() => {
      onTranscriptChange?.(live.blocks);
    }, [live.blocks, onTranscriptChange]);

    if (preview) return preview;
    return (
      <TodoContextsProvider timeline={todoTimeline} details={todoDetails}>
        <ToolDetailsDrawerScope
          sessionId={props.loadingTranscript ? undefined : props.sessionKey}
          workspaceCwd={props.workspaceCwd}
        >
          <TurnToolJump.Provider
            value={
              !props.loadingTranscript &&
              props.sessionKey &&
              props.sessionKey === props.trajectorySessionId &&
              props.sessionKey === props.sourceSessionId
                ? props.trajectoryOpenFromChat
                : undefined
            }
          >
            <TranscriptViewport
              {...props}
              ref={ref}
              sessionViewportComponent={DaemonTranscriptViewport}
              messages={displayMessages}
              transcriptBlockCount={live.blocks.length}
            />
          </TurnToolJump.Provider>
        </ToolDetailsDrawerScope>
      </TodoContextsProvider>
    );
  }),
);

export type LiveRewindDialogProps = Omit<
  Parameters<typeof RewindDialog>[0],
  'blocks'
>;

export const LiveRewindDialog = memo(function LiveRewindDialog(
  props: LiveRewindDialogProps,
) {
  const { blocks } = useAnimationFrameTranscriptSnapshot({
    structuralOnly: true,
  });
  return <RewindDialog {...props} blocks={blocks} />;
});
