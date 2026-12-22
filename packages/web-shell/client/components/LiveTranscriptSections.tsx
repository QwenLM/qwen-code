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
  useState,
  type ReactNode,
} from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { useAnimationFrameTranscriptSnapshot } from '../hooks/useAnimationFrameTranscriptBlocks';
import { useMessagesFromBlocks } from '../hooks/useMessages';
import type { getTranslator } from '../i18n';
import {
  getMessageProjectionDelta,
  isModelSwitchMessage,
  type MessageProjectionDelta,
} from '../utils/modelSwitchMessages';
import {
  resolveTodoProjection,
  type TodoProjectionCache,
} from '../utils/todos';
import {
  buildWaitingActivity,
  buildWaitingTokenUsage,
} from '../utils/waitingActivity';
import { TodoContextsProvider } from '../WebShellContexts';
import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';
import type { MessageListHandle } from './MessageList';
import {
  TranscriptViewport,
  type TranscriptViewportProps,
} from './TranscriptViewport';
import { RewindDialog } from './dialogs/RewindDialog';
import { WaitingMinigame } from './WaitingMinigame';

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
  const recapRawInsertIndex = includeRecap
    ? resolveRecapInsertIndex(sourceMessages, recapMessage)
    : -1;
  let hiddenCount = 0;
  let lastHiddenIndex = -1;
  let displayMessages: Message[] | undefined = includeRecap ? [] : undefined;

  for (let i = 0; i < sourceMessages.length; i += 1) {
    if (includeRecap && i === recapRawInsertIndex) {
      displayMessages!.push(recapMessage.message);
    }
    const message = sourceMessages[i]!;
    if (isModelSwitchMessage(message)) {
      hiddenCount += 1;
      lastHiddenIndex = i;
      displayMessages ??= sourceMessages.slice(0, i);
    } else if (displayMessages) {
      displayMessages.push(message);
    }
  }
  if (includeRecap && recapRawInsertIndex === sourceMessages.length) {
    displayMessages!.push(recapMessage.message);
  }

  return {
    sourceMessages,
    recapMessage,
    displayMessages: displayMessages ?? sourceMessages,
    hiddenCount,
    lastHiddenIndex,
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
      let appendedHiddenCount = 0;
      let nextLastHiddenIndex = previous.lastHiddenIndex;
      let filteredTail: Message[] | undefined;
      for (
        let i = delta.appendedStartIndex;
        i < sourceMessages.length;
        i += 1
      ) {
        const message = sourceMessages[i]!;
        if (isModelSwitchMessage(message)) {
          appendedHiddenCount += 1;
          nextLastHiddenIndex = i;
          filteredTail ??= sourceMessages.slice(delta.appendedStartIndex, i);
        } else if (filteredTail) {
          filteredTail.push(message);
        }
      }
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
        <TranscriptViewport
          {...props}
          ref={ref}
          sessionViewportComponent={DaemonTranscriptViewport}
          messages={displayMessages}
          transcriptBlockCount={live.blocks.length}
        />
      </TodoContextsProvider>
    );
  }),
);

export interface LiveWaitingMinigameProps {
  open: boolean;
  onClose: () => void;
  onSelectActivity: (messageId: string) => void;
  gamesEnabled: boolean;
  t: ReturnType<typeof getTranslator>;
  tokenUsageInput: Parameters<typeof buildWaitingTokenUsage>[1];
  tokenCount: Parameters<typeof buildWaitingTokenUsage>[2];
  contextWindow: Parameters<typeof buildWaitingTokenUsage>[3];
}

/** Stable fallback so the memo boundary survives a turn with no usage yet. */
export const EMPTY_TOKEN_USAGE_INPUT: LiveWaitingMinigameProps['tokenUsageInput'] =
  {};

const MountedLiveWaitingMinigame = memo(function MountedLiveWaitingMinigame({
  open,
  onClose,
  onSelectActivity,
  gamesEnabled,
  t,
  tokenUsageInput,
  tokenCount,
  contextWindow,
}: LiveWaitingMinigameProps) {
  const { blocks, blockChangeSummary } = useAnimationFrameTranscriptSnapshot({
    structuralOnly: true,
  });
  const messages = useMessagesFromBlocks(t, blocks, blockChangeSummary);
  const activity = useMemo(() => buildWaitingActivity(messages), [messages]);
  const tokenUsage = useMemo(
    () =>
      buildWaitingTokenUsage(
        messages,
        tokenUsageInput,
        tokenCount,
        contextWindow,
      ),
    [contextWindow, messages, tokenCount, tokenUsageInput],
  );
  return (
    <WaitingMinigame
      open={open}
      onClose={onClose}
      activity={activity}
      tokenUsage={tokenUsage}
      onSelectActivity={onSelectActivity}
      gamesEnabled={gamesEnabled}
    />
  );
});

export const LiveWaitingMinigame = memo(function LiveWaitingMinigame(
  props: LiveWaitingMinigameProps,
) {
  // Defer mounting the second transcript pipeline until the user opens the card
  // during this wait, then keep it mounted across close/reopen so
  // WaitingMinigame preserves its paused boards until the turn finishes.
  const [everOpened, setEverOpened] = useState(props.open);
  if (props.open && !everOpened) setEverOpened(true);
  if (!props.open && !everOpened) return null;
  return <MountedLiveWaitingMinigame {...props} />;
});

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
