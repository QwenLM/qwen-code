// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef, forwardRef, useImperativeHandle } from 'react';
import { useReplyQuoteMessageListBridge } from '../components/reply-quote-bridge.js';
import type { MessageListHandle } from '../components/MessageList.js';
import type { EditorHandle } from '../hooks/useComposerCore.js';
import {
  buildReplyQuoteSearchMatch,
  createReplyQuote,
  type ReplyQuote,
} from '../utils/reply-quote.js';
import type { SessionChatController } from './contract.js';
import { regionsToCapabilities } from './capabilities.js';

const captured = vi.hoisted(() => ({
  transcript: undefined as Record<string, unknown> | undefined,
  editor: undefined as Record<string, unknown> | undefined,
  scrollToMessage: vi.fn<MessageListHandle['scrollToMessage']>(() => true),
  scrollToBottom: vi.fn(),
  addReplyQuote: vi.fn<(quote: ReplyQuote) => void>(),
}));

vi.mock('../components/TranscriptViewport.js', () => ({
  TranscriptViewport: forwardRef(function MockTranscriptViewport(
    props: Record<string, unknown>,
    ref,
  ) {
    captured.transcript = props;
    useImperativeHandle(ref, () => ({
      scrollToMessage: captured.scrollToMessage,
      scrollToBottom: captured.scrollToBottom,
    }));
    return <div data-testid="transcript-viewport" />;
  }),
}));

vi.mock('../components/ChatEditor.js', () => ({
  ChatEditor: forwardRef(function MockChatEditor(
    props: Record<string, unknown>,
    ref,
  ) {
    captured.editor = props;
    useImperativeHandle(ref, () => ({
      addReplyQuote: captured.addReplyQuote,
    }));
    return <div data-testid="chat-editor" />;
  }),
}));

vi.mock('../i18n.js', () => ({
  useI18n: () => ({ t: (key: string) => `localized:${key}` }),
}));

import { ChatSurface } from './ChatSurface.js';
import { cleanupReact, mountReact } from '../test/reactHarness.js';
import { replyQuote } from '../test/replyQuoteHelper.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const transcriptQuote = () =>
  captured.transcript?.onQuoteReply as ((q: ReplyQuote) => void) | undefined;
const transcriptLocate = () =>
  captured.transcript?.onLocateReplyQuote as
    | ((q: ReplyQuote) => void)
    | undefined;
const editorLocate = () =>
  captured.editor?.onLocateReplyQuote as ((q: ReplyQuote) => void) | undefined;

function fakeController(): SessionChatController {
  return {
    kind: 'managed',
    sessionId: 's-quote',
    storageKey: 'draft:s-quote',
    operations: [],
    messages: [],
    transcriptState: 'ready',
    phase: 'idle',
    submit: vi.fn(async () => ({ admission: 'accepted' as const })),
    cancel: vi.fn(async () => {}),
    loadOlder: vi.fn(async () => {}),
    hasOlderHistory: false,
    loadingOlderHistory: false,
    historyPaginationError: false,
    historyCapacityReached: false,
    pendingApprovals: [],
    pendingQuestions: [],
    respondApproval: vi.fn(async () => {}),
    respondQuestion: vi.fn(async () => {}),
    capabilities: regionsToCapabilities([]),
  } as unknown as SessionChatController;
}

describe('ChatSurface reply-quote wiring', () => {
  beforeEach(() => {
    captured.transcript = undefined;
    captured.editor = undefined;
    captured.scrollToMessage.mockReset().mockReturnValue(true);
    captured.scrollToBottom.mockReset();
    captured.addReplyQuote.mockReset();
  });

  afterEach(() => {
    cleanupReact();
  });

  it('wires selection quoting into composer and chip locate back into transcript while preserving external refs', () => {
    const transcriptRef = createRef<MessageListHandle>();
    const composerRef = createRef<EditorHandle>();
    const onNotice = vi.fn();
    const quote = createReplyQuote({
      messageId: 'assistant-5',
      text: 'Exponential backoff',
      prefix: 'Use ',
      suffix: ' here',
      recordId: 'rec-5',
    })!;

    mountReact(
      <ChatSurface
        controller={fakeController()}
        transcriptRef={transcriptRef}
        composerRef={composerRef}
        composerProps={{ onImageIngestionNotice: onNotice }}
      />,
    );

    expect(transcriptRef.current?.scrollToMessage).toBe(
      captured.scrollToMessage,
    );
    expect(composerRef.current?.addReplyQuote).toBe(captured.addReplyQuote);

    const onQuoteReply = transcriptQuote();
    expect(onQuoteReply).toBeTypeOf('function');
    onQuoteReply!(quote);
    expect(captured.addReplyQuote).toHaveBeenCalledWith(quote);

    const onLocateFromEditor = editorLocate();
    expect(onLocateFromEditor).toBeTypeOf('function');
    onLocateFromEditor!(quote);
    expect(captured.scrollToMessage).toHaveBeenCalledWith(
      'assistant-5',
      undefined,
      buildReplyQuoteSearchMatch(quote),
      ['rec-5'],
    );
    expect(onNotice).not.toHaveBeenCalled();

    // Missing source message degrades gracefully with warning notice and no throw.
    captured.scrollToMessage.mockReturnValueOnce(false);
    const onLocateFromTranscript = transcriptLocate();
    expect(() => onLocateFromTranscript!(quote)).not.toThrow();
    expect(onNotice).toHaveBeenCalledWith(
      'warning',
      'localized:replyQuote.sourceUnavailable',
    );
  });

  it('disables quoting when composer is hidden or disabled and routes error notices to onError', () => {
    const onError = vi.fn();
    mountReact(
      <ChatSurface
        controller={fakeController()}
        composerVisible={false}
        onError={onError}
      />,
    );
    expect(captured.transcript?.onQuoteReply).toBeUndefined();

    cleanupReact();

    mountReact(<ChatSurface controller={fakeController()} onError={onError} />);
    const noticeHandler = captured.editor?.onImageIngestionNotice as
      | ((tone: 'warning' | 'error', message: string) => void)
      | undefined;
    expect(noticeHandler).toBeTypeOf('function');
    noticeHandler!('error', 'Too long');
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'Too long');
  });

  it('bridges selection quoting and locate across custom transcriptContent (App.tsx shape)', () => {
    const customScroll = vi.fn(() => true);
    let bridgedQuoteFn: ((q: ReplyQuote) => void) | undefined;
    const quote = replyQuote('assistant-custom', 'Bridged excerpt');

    function CustomMessageListConsumer() {
      const { effectiveOnQuoteReply } = useReplyQuoteMessageListBridge(
        undefined,
        undefined,
        customScroll,
      );
      bridgedQuoteFn = effectiveOnQuoteReply;
      return <div data-testid="custom-transcript" />;
    }

    mountReact(
      <ChatSurface
        controller={fakeController()}
        transcriptContent={<CustomMessageListConsumer />}
      />,
    );

    expect(bridgedQuoteFn).toBeTypeOf('function');
    bridgedQuoteFn!(quote);
    expect(captured.addReplyQuote).toHaveBeenCalledWith(quote);

    const onLocateFromEditor = editorLocate();
    expect(onLocateFromEditor).toBeTypeOf('function');
    onLocateFromEditor!(quote);
    expect(customScroll).toHaveBeenCalledWith(
      'assistant-custom',
      undefined,
      buildReplyQuoteSearchMatch(quote),
      undefined,
    );

    const outerScroll = vi.fn(() => true);
    cleanupReact();
    mountReact(
      <ChatSurface
        controller={fakeController()}
        transcriptRef={
          {
            current: { scrollToMessage: outerScroll, scrollToBottom: vi.fn() },
          } as never
        }
        transcriptContent={<CustomMessageListConsumer />}
      />,
    );
    editorLocate()!(quote);
    expect(outerScroll).toHaveBeenCalledWith(
      'assistant-custom',
      undefined,
      buildReplyQuoteSearchMatch(quote),
      undefined,
    );
  });
});
