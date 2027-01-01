// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QWEN_AGENT_MESSAGE_META_KEY,
  type DaemonBackgroundTurn,
  type DaemonStatusTranscriptBlock,
  type DaemonTextTranscriptBlock,
  type DaemonToolTranscriptBlock,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../adapters/transcriptToMessages';
import type { DaemonPromptSettledEvent } from './session/types';
import {
  clearSidechannelFollowupSuggestion,
  publishSidechannelFollowupSuggestion,
} from './followupSidechannel';
import {
  hasSettledLiveTurnAnswer,
  hasStreamingForegroundTail,
  useDaemonFollowupSuggestion,
} from './useDaemonFollowupSuggestion';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const harness = vi.hoisted(() => ({
  blocks: [] as DaemonTranscriptBlock[],
  lastFollowupSuggestion: undefined as
    | { suggestions?: string[]; text?: string }
    | undefined,
  listeners: new Set<() => void>(),
  settledListeners: new Set<(event: DaemonPromptSettledEvent) => void>(),
}));

vi.mock('./session/DaemonSessionProvider.js', () => ({
  useDaemonConnection: () => ({
    sessionId: 'sess-1',
    catchingUp: false,
    loadingTranscript: false,
  }),
  useDaemonTranscriptStore: () => ({
    subscribe: (listener: () => void) => {
      harness.listeners.add(listener);
      return () => harness.listeners.delete(listener);
    },
    getSnapshot: () => ({
      blocks: harness.blocks,
      lastFollowupSuggestion: harness.lastFollowupSuggestion,
    }),
    clearFollowupSuggestion: () => {
      harness.lastFollowupSuggestion = undefined;
    },
  }),
  useDaemonPromptSettled: (
    listener?: (event: DaemonPromptSettledEvent) => void,
  ) => {
    if (!listener) return;
    harness.settledListeners.clear();
    harness.settledListeners.add(listener);
  },
}));

const BG_TURN: DaemonBackgroundTurn = {
  turnId: 'bg-turn-1',
  kind: 'agent',
  taskId: 'task-1',
  label: 'research agent',
  startedAt: 20,
};

function textBlock(
  id: string,
  kind: 'user' | 'assistant',
  text: string,
  extra: Partial<DaemonTextTranscriptBlock> & {
    author?: { name: string };
  } = {},
): DaemonTextTranscriptBlock {
  return {
    id,
    kind,
    text,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function toolBlock(id: string): DaemonToolTranscriptBlock {
  return {
    id,
    kind: 'tool',
    toolCallId: `call-${id}`,
    title: 'Read',
    status: 'completed',
    preview: { kind: 'text', text: '' },
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function statusBlock(
  id: string,
  extra: Partial<DaemonStatusTranscriptBlock> = {},
): DaemonStatusTranscriptBlock {
  return {
    id,
    kind: 'status',
    text: 'status',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function projectedHasSettledMainTurn(
  blocks: readonly DaemonTranscriptBlock[],
  promptId: string,
): boolean {
  return hasSettledLiveTurnAnswer(
    transcriptBlocksToDaemonMessages(blocks),
    promptId,
  );
}

const mainUser = textBlock('u1', 'user', 'Check the build', {
  promptId: 'main-turn',
});
const mainSettled = textBlock('a1', 'assistant', 'Build is green.', {
  promptId: 'main-turn',
  streaming: false,
});
const mainStreaming = textBlock('a1-s', 'assistant', 'Building...', {
  promptId: 'main-turn',
  streaming: true,
});

describe('hasStreamingForegroundTail', () => {
  it('detects a streaming foreground answer and ignores settled tails', () => {
    expect(hasStreamingForegroundTail([mainUser, mainStreaming])).toBe(true);
    expect(hasStreamingForegroundTail([mainUser, mainSettled])).toBe(false);
    expect(hasStreamingForegroundTail([mainUser])).toBe(false);
    expect(hasStreamingForegroundTail([])).toBe(false);
  });

  it('skips non-message blocks when locating the tail', () => {
    expect(
      hasStreamingForegroundTail([mainUser, mainStreaming, toolBlock('t1')]),
    ).toBe(true);
    expect(
      hasStreamingForegroundTail([mainUser, mainSettled, toolBlock('t1')]),
    ).toBe(false);
  });

  it('does not mask a settled main turn while a backgroundTurn streams (top-level or meta)', () => {
    const topLevelBg = [
      mainUser,
      mainSettled,
      textBlock('bg-start', 'assistant', 'Start', {
        backgroundTurn: BG_TURN,
        meta: {
          source: 'background_notification_turn_started',
          backgroundTurn: BG_TURN,
        },
      }),
      textBlock('bg-stream', 'assistant', 'Still working in background', {
        streaming: true,
        backgroundTurn: BG_TURN,
      }),
    ];
    expect(projectedHasSettledMainTurn(topLevelBg, 'main-turn')).toBe(true);
    expect(hasStreamingForegroundTail(topLevelBg)).toBe(false);

    const metaBg = [
      mainUser,
      mainSettled,
      textBlock('bg-meta-stream', 'assistant', 'Still working via meta', {
        streaming: true,
        meta: { backgroundTurn: BG_TURN },
      }),
    ];
    expect(projectedHasSettledMainTurn(metaBg, 'main-turn')).toBe(true);
    expect(hasStreamingForegroundTail(metaBg)).toBe(false);
  });

  it('recognizes backgroundTurn inherited through a registered promptId', () => {
    const inheritedFromAssistant = [
      mainUser,
      mainSettled,
      textBlock('bg-start', 'assistant', 'Start', {
        backgroundTurn: BG_TURN,
        meta: {
          source: 'background_notification_turn_started',
          backgroundTurn: BG_TURN,
        },
      }),
      textBlock('bg-inherited', 'assistant', 'Streaming without field', {
        promptId: BG_TURN.turnId,
        streaming: true,
      }),
    ];
    expect(
      projectedHasSettledMainTurn(inheritedFromAssistant, 'main-turn'),
    ).toBe(true);
    expect(hasStreamingForegroundTail(inheritedFromAssistant)).toBe(false);

    const inheritedFromStatus = [
      mainUser,
      mainSettled,
      statusBlock('bg-status', {
        backgroundTurn: BG_TURN,
        source: 'background_notification_turn_started',
      }),
      textBlock('bg-inherited-2', 'assistant', 'Streaming after status', {
        promptId: BG_TURN.turnId,
        streaming: true,
      }),
    ];
    expect(projectedHasSettledMainTurn(inheritedFromStatus, 'main-turn')).toBe(
      true,
    );
    expect(hasStreamingForegroundTail(inheritedFromStatus)).toBe(false);
  });

  it('does not treat a background_task_completed block as registering a background promptId', () => {
    const completedOnly = [
      mainUser,
      mainSettled,
      textBlock('bg-done', 'assistant', 'Done', {
        backgroundTurn: BG_TURN,
        meta: { source: 'background_task_completed' },
      }),
      textBlock('fg-stream', 'assistant', 'Foreground streaming', {
        promptId: BG_TURN.turnId,
        streaming: true,
      }),
    ];
    expect(projectedHasSettledMainTurn(completedOnly, 'main-turn')).toBe(false);
    expect(hasStreamingForegroundTail(completedOnly)).toBe(true);
  });

  it('skips streaming sub-agent, agent-message, slash-command, and compression-progress tails', () => {
    const subAgent = [
      mainUser,
      mainSettled,
      textBlock('sub-1', 'assistant', 'Sub-agent thinking', {
        streaming: true,
        parentToolCallId: 'call-agent-1',
      }),
    ];
    expect(projectedHasSettledMainTurn(subAgent, 'main-turn')).toBe(true);
    expect(hasStreamingForegroundTail(subAgent)).toBe(false);

    const liveAgentMessage = [
      mainUser,
      mainSettled,
      textBlock('ag-1', 'assistant', 'Peer agent reply', {
        streaming: true,
        meta: {
          [QWEN_AGENT_MESSAGE_META_KEY]: {
            kind: 'agent_message',
            author: { agentId: 'reviewer', name: 'Reviewer' },
          },
        },
      }),
    ];
    expect(projectedHasSettledMainTurn(liveAgentMessage, 'main-turn')).toBe(
      true,
    );
    expect(hasStreamingForegroundTail(liveAgentMessage)).toBe(false);

    const exportedAgentMessage = [
      mainUser,
      mainSettled,
      textBlock('ag-2', 'assistant', 'Exported agent reply', {
        streaming: true,
        author: { name: 'Reviewer' },
      }),
    ];
    expect(projectedHasSettledMainTurn(exportedAgentMessage, 'main-turn')).toBe(
      true,
    );
    expect(hasStreamingForegroundTail(exportedAgentMessage)).toBe(false);

    const slashCommand = [
      mainUser,
      mainSettled,
      textBlock('slash-1', 'assistant', 'Command output...', {
        streaming: true,
        meta: { source: 'slash_command' },
      }),
    ];
    expect(projectedHasSettledMainTurn(slashCommand, 'main-turn')).toBe(true);
    expect(hasStreamingForegroundTail(slashCommand)).toBe(false);

    const compressionProgress = [
      mainUser,
      mainSettled,
      textBlock('comp-1', 'assistant', 'Compressing context...', {
        streaming: true,
        meta: { contextCompression: { phase: 'progress' } },
      }),
    ];
    expect(projectedHasSettledMainTurn(compressionProgress, 'main-turn')).toBe(
      true,
    );
    expect(hasStreamingForegroundTail(compressionProgress)).toBe(false);

    const compressionNotice = [
      mainUser,
      mainSettled,
      textBlock('comp-2', 'assistant', 'Compaction payload...', {
        streaming: true,
        meta: {
          contextCompressionNotice: {
            phase: 'notice',
            instructionsLimit: 2000,
          },
        },
      }),
    ];
    expect(projectedHasSettledMainTurn(compressionNotice, 'main-turn')).toBe(
      true,
    );
    expect(hasStreamingForegroundTail(compressionNotice)).toBe(false);
  });

  it('falls back to projection on whitespace-only or insight-only streaming tails', () => {
    const whitespace = [
      mainUser,
      mainSettled,
      textBlock('ws-1', 'assistant', '   ', {
        promptId: 'next-turn',
        streaming: true,
      }),
    ];
    expect(projectedHasSettledMainTurn(whitespace, 'main-turn')).toBe(true);
    expect(hasStreamingForegroundTail(whitespace)).toBe(false);

    const insightOnly = [
      mainUser,
      mainSettled,
      textBlock(
        'ins-1',
        'assistant',
        '{"insight_progress":{"stage":"scan","progress":0.5}}',
        { promptId: 'next-turn', streaming: true },
      ),
    ];
    expect(projectedHasSettledMainTurn(insightOnly, 'main-turn')).toBe(true);
    expect(hasStreamingForegroundTail(insightOnly)).toBe(false);
  });

  it('keeps short-circuiting a foreground stream when non-foreground blocks trail it', () => {
    expect(
      hasStreamingForegroundTail([
        mainUser,
        mainStreaming,
        textBlock('notif-u', 'user', 'Task finished', {
          meta: { source: 'background_task_completed' },
        }),
      ]),
    ).toBe(true);
    expect(
      hasStreamingForegroundTail([
        mainUser,
        mainStreaming,
        textBlock('sub-2', 'assistant', 'Sub-agent note', {
          streaming: false,
          parentToolCallId: 'call-agent-2',
        }),
      ]),
    ).toBe(true);
    expect(
      hasStreamingForegroundTail([
        mainUser,
        mainStreaming,
        textBlock('bg-2', 'assistant', 'Background note', {
          streaming: false,
          backgroundTurn: BG_TURN,
        }),
      ]),
    ).toBe(true);
  });
});

describe('useDaemonFollowupSuggestion lazy short-circuit integration', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    harness.blocks = [];
    harness.lastFollowupSuggestion = undefined;
    harness.listeners.clear();
    harness.settledListeners.clear();
    clearSidechannelFollowupSuggestion('sess-1');
  });

  it('keeps followup suggestions visible when background or sub-agent blocks stream after a settled main turn', () => {
    let latestSuggestions: string[] = [];
    const getMessages = vi.fn(() =>
      transcriptBlocksToDaemonMessages(harness.blocks),
    );
    harness.blocks = [mainUser, mainSettled];
    publishSidechannelFollowupSuggestion({
      sessionId: 'sess-1',
      daemonPromptId: 'main-turn',
      suggestion: 'Run tests next',
      suggestions: ['Run tests next'],
    });

    function Harness() {
      const { followupSuggestions } = useDaemonFollowupSuggestion({
        getMessages,
      });
      latestSuggestions = followupSuggestions;
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(createElement(Harness)));

    act(() => {
      for (const listener of harness.settledListeners) {
        listener({
          sessionId: 'sess-1',
          promptId: 'main-turn',
          outcome: 'completed',
          stopReason: 'end_turn',
          replay: false,
        });
      }
    });
    expect(latestSuggestions).toEqual(['Run tests next']);

    const emitBlocks = (next: DaemonTranscriptBlock[]) => {
      harness.blocks = next;
      act(() => {
        for (const listener of harness.listeners) listener();
      });
    };

    // Background agent streaming with top-level backgroundTurn must not hide suggestions.
    emitBlocks([
      mainUser,
      mainSettled,
      textBlock('bg-start', 'assistant', 'Start', {
        backgroundTurn: BG_TURN,
        meta: {
          source: 'background_notification_turn_started',
          backgroundTurn: BG_TURN,
        },
      }),
      textBlock('bg-s1', 'assistant', 'Still researching', {
        streaming: true,
        backgroundTurn: BG_TURN,
      }),
    ]);
    expect(latestSuggestions).toEqual(['Run tests next']);

    // Inherited background promptId without backgroundTurn on the chunk must not hide suggestions.
    emitBlocks([
      mainUser,
      mainSettled,
      textBlock('bg-start', 'assistant', 'Start', {
        backgroundTurn: BG_TURN,
        meta: {
          source: 'background_notification_turn_started',
          backgroundTurn: BG_TURN,
        },
      }),
      textBlock('bg-s2', 'assistant', 'More background output', {
        promptId: BG_TURN.turnId,
        streaming: true,
      }),
    ]);
    expect(latestSuggestions).toEqual(['Run tests next']);

    // Streaming sub-agent block must not hide suggestions.
    emitBlocks([
      mainUser,
      mainSettled,
      textBlock('sub-s1', 'assistant', 'Sub-agent progress', {
        streaming: true,
        parentToolCallId: 'call-agent-9',
      }),
    ]);
    expect(latestSuggestions).toEqual(['Run tests next']);

    // A genuine new foreground streaming answer must short-circuit without projecting.
    const callsBeforeForegroundStream = getMessages.mock.calls.length;
    emitBlocks([
      mainUser,
      mainSettled,
      textBlock('u2', 'user', 'Another question', { promptId: 'turn-2' }),
      textBlock('a2', 'assistant', 'Answering...', {
        promptId: 'turn-2',
        streaming: true,
      }),
    ]);
    expect(latestSuggestions).toEqual([]);
    expect(getMessages.mock.calls.length).toBe(callsBeforeForegroundStream);
  });
});
