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
import { filterModelSwitchMessages } from '../utils/modelSwitchMessages';
import {
  computeTodoDetails,
  computeTodoTimeline,
  todoDetailSignature,
  todoTimelineSignature,
  type TodoDetail,
  type TodoSnapshotDiff,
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

export function buildDisplayMessages(
  messages: Message[],
  recapMessage: LocalAnchoredMessage | null,
): Message[] {
  if (!recapMessage) return filterModelSwitchMessages(messages);
  const result = [...messages];
  const anchorIndex = recapMessage.anchorAfterId
    ? result.findIndex((message) => message.id === recapMessage.anchorAfterId)
    : -1;
  result.splice(
    anchorIndex >= 0
      ? anchorIndex + 1
      : Math.min(recapMessage.anchorIndex, result.length),
    0,
    recapMessage.message,
  );
  return filterModelSwitchMessages(result);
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
    const displayMessages = useMemo(
      () =>
        buildDisplayMessages(
          messages.length === 0 && pendingWelcomeMessage
            ? [pendingWelcomeMessage]
            : messages,
          recapMessage,
        ),
      [messages, pendingWelcomeMessage, recapMessage],
    );

    const todoTimelineCacheRef = useRef<{
      signature: string;
      timeline: Map<string, TodoSnapshotDiff>;
    } | null>(null);
    const todoTimeline = useMemo(() => {
      const signature = todoTimelineSignature(messages);
      const cached = todoTimelineCacheRef.current;
      if (cached && cached.signature === signature) return cached.timeline;
      const timeline = computeTodoTimeline(messages);
      todoTimelineCacheRef.current = { signature, timeline };
      return timeline;
    }, [messages]);

    const todoDetailCacheRef = useRef<{
      signature: string;
      details: Map<string, TodoDetail>;
    } | null>(null);
    const todoDetails = useMemo(() => {
      const signature = todoDetailSignature(messages);
      const cached = todoDetailCacheRef.current;
      if (cached && cached.signature === signature) return cached.details;
      const details = computeTodoDetails(messages);
      todoDetailCacheRef.current = { signature, details };
      return details;
    }, [messages]);

    useLayoutEffect(() => {
      messagesRef.current = messages;
    }, [messages, messagesRef]);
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
          pinnedPrompt={props.pinnedPrompt ?? true}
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
