/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  memo,
  forwardRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from 'react';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptBlockChangeSummary,
} from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { filterModelSwitchMessages } from '../utils/modelSwitchMessages';
import { useAnimationFrameTranscriptSnapshot } from '../hooks/useAnimationFrameTranscriptBlocks';
import { projectStreamingTailMessages } from '../hooks/useMessages';
import type { getTranslator } from '../i18n';
import type { MessageListHandle } from './MessageList';
import {
  TranscriptViewport,
  type TranscriptViewportProps,
} from './TranscriptViewport';
import { DaemonTranscriptViewport } from './DaemonTranscriptViewport';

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

type LiveMessageListProps = Omit<
  TranscriptViewportProps,
  'messages' | 'transcriptBlockCount'
> & {
  baselineBlocks: readonly DaemonTranscriptBlock[];
  baselineSummary?: DaemonTranscriptBlockChangeSummary;
  baselineMessages: Message[];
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
      baselineBlocks,
      baselineSummary,
      baselineMessages,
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
    const messages = useMemo(
      () =>
        projectStreamingTailMessages(
          {
            blocks: baselineBlocks,
            messages: baselineMessages,
            t,
            blockChangeSummary: baselineSummary,
          },
          live.blocks,
          t,
          live.blockChangeSummary,
        ) ?? baselineMessages,
      [
        baselineBlocks,
        baselineMessages,
        baselineSummary,
        live.blockChangeSummary,
        live.blocks,
        t,
      ],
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
    useLayoutEffect(() => {
      messagesRef.current = messages;
    }, [messages, messagesRef]);
    useEffect(() => {
      onTranscriptChange?.(live.blocks);
    }, [live.blocks, onTranscriptChange]);

    if (preview) return preview;
    return (
      <TranscriptViewport
        {...props}
        ref={ref}
        sessionViewportComponent={DaemonTranscriptViewport}
        messages={displayMessages}
        transcriptBlockCount={live.blocks.length}
      />
    );
  }),
);
