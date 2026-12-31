// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  getFallbackUserTurnStartedAt,
  useAppTranscriptSummary,
  type AppTranscriptSummaryResult,
} from './useAppTranscriptSummary';
import {
  publishBackgroundAgentResolutions,
  resetBackgroundAgentResolutionsForTesting,
} from './background-agent-resolutions';
import { hasActiveTaskActivity } from '../utils/taskActivity';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const testStore = vi.hoisted(() => {
  let blocks: readonly DaemonTranscriptBlock[] = [];
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => ({ blocks }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setBlocks(nextBlocks: readonly DaemonTranscriptBlock[]) {
      blocks = nextBlocks;
      listeners.forEach((listener) => listener());
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useTranscriptStore: () => testStore,
}));

const noopT = ((key: string) => key) as Parameters<
  typeof useAppTranscriptSummary
>[0]['t'];

function userBlock(
  id: string,
  text: string,
  extra?: Partial<Extract<DaemonTranscriptBlock, { kind: 'user' }>>,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'user',
    text,
    clientReceivedAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
    ...extra,
  };
}

function assistantBlock(
  id: string,
  text: string,
  extra?: Partial<Extract<DaemonTranscriptBlock, { kind: 'assistant' }>>,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text,
    clientReceivedAt: 1100,
    createdAt: 1100,
    updatedAt: 1100,
    ...extra,
  };
}

describe('useAppTranscriptSummary', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = null;
    container = null;
    testStore.setBlocks([]);
    resetBackgroundAgentResolutionsForTesting();
  });

  function mountHarness(initialProps?: {
    failedPromptMessageId?: string | null;
    failedPromptRetryKey?: string;
    failedPromptRetryMatches?: (
      blocks: readonly DaemonTranscriptBlock[],
    ) => boolean;
  }) {
    let renders = 0;
    let latest: AppTranscriptSummaryResult | undefined;

    function Harness(props: {
      failedPromptMessageId: string | null;
      failedPromptRetryKey: string;
      failedPromptRetryMatches?: (
        blocks: readonly DaemonTranscriptBlock[],
      ) => boolean;
    }) {
      renders += 1;
      latest = useAppTranscriptSummary({
        t: noopT,
        sessionId: 'session-1',
        failedPromptMessageId: props.failedPromptMessageId,
        failedPromptRetryKey: props.failedPromptRetryKey,
        failedPromptRetryMatches: props.failedPromptRetryMatches,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderProps = (override?: typeof initialProps) => {
      act(() => {
        root!.render(
          <Harness
            failedPromptMessageId={
              override?.failedPromptMessageId ??
              initialProps?.failedPromptMessageId ??
              null
            }
            failedPromptRetryKey={
              override?.failedPromptRetryKey ??
              initialProps?.failedPromptRetryKey ??
              ''
            }
            failedPromptRetryMatches={
              override?.failedPromptRetryMatches ??
              initialProps?.failedPromptRetryMatches
            }
          />,
        );
      });
    };

    renderProps();
    return {
      getRenders: () => renders,
      getLatest: () => latest!,
      rerender: renderProps,
    };
  }

  it('causes zero re-renders for subsequent plain-text prompts, assistant streaming, and thought blocks', () => {
    const h = mountHarness();
    expect(h.getRenders()).toBe(1);
    expect(h.getLatest().summary.hasVisibleMessages).toBe(false);

    // First message flips empty -> non-empty (1 expected render).
    act(() => {
      testStore.setBlocks([userBlock('u1', 'first prompt')]);
    });
    expect(h.getRenders()).toBe(2);
    expect(h.getLatest().summary.hasVisibleMessages).toBe(true);
    const stableSummary = h.getLatest().summary;

    // Subsequent plain-text user messages, thoughts, and streaming assistant
    // chunks must NOT re-render the top-level consumer.
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'first prompt'),
        {
          id: 'th1',
          kind: 'thought',
          text: 'thinking...',
          clientReceivedAt: 1050,
          createdAt: 1050,
          updatedAt: 1050,
        },
        assistantBlock('a1', 'hello', { streaming: true }),
      ]);
    });
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'first prompt'),
        assistantBlock('a1', 'hello world', { streaming: false }),
        userBlock('u2', 'second prompt'),
      ]);
    });
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'first prompt'),
        assistantBlock('a1', 'hello world', { streaming: false }),
        userBlock('u2', 'second prompt'),
        assistantBlock('a2', 'reply 2', { streaming: false }),
        userBlock('u3', 'third prompt'),
      ]);
    });

    expect(h.getRenders()).toBe(2);
    expect(h.getLatest().summary).toBe(stableSummary);
    expect(
      h
        .getLatest()
        .getLatestMessages()
        .map((m) => m.id),
    ).toContain('u3');
  });

  it('re-renders on sparse events: pending permission, turn error, attachments, tool/todo transitions, and compression', () => {
    testStore.setBlocks([userBlock('u1', 'start')]);
    const h = mountHarness();
    expect(h.getRenders()).toBe(1);

    // 1. Pending permission arrives -> re-renders once.
    const permBlock: DaemonTranscriptBlock = {
      id: 'p1',
      kind: 'permission',
      requestId: 'req-1',
      title: 'Run shell',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      preview: { kind: 'text', text: 'ls' },
      clientReceivedAt: 1200,
      createdAt: 1200,
      updatedAt: 1200,
    };
    act(() => {
      testStore.setBlocks([userBlock('u1', 'start'), permBlock]);
    });
    expect(h.getRenders()).toBe(2);
    expect(h.getLatest().summary.rawPendingApproval?.id).toBe('req-1');

    // Unrelated text while permission is unchanged -> 0 re-renders.
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'start'),
        permBlock,
        assistantBlock('a1', 'waiting'),
      ]);
    });
    expect(h.getRenders()).toBe(2);

    // Permission resolved -> re-renders back to null.
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'start'),
        { ...permBlock, resolved: 'allow' },
        assistantBlock('a1', 'waiting'),
      ]);
    });
    expect(h.getRenders()).toBe(3);
    expect(h.getLatest().summary.rawPendingApproval).toBeNull();

    // 2. Retryable turn error appears -> re-renders.
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'start'),
        {
          id: 'err1',
          kind: 'error',
          text: 'Rate limited',
          source: 'turn_error',
          clientReceivedAt: 1300,
          createdAt: 1300,
          updatedAt: 1300,
        },
      ]);
    });
    expect(h.getRenders()).toBe(4);
    expect(h.getLatest().summary.retryableTurnError?.id).toBe('err1');

    // 3. Tool block appears -> updates toolActivityMessages & attachmentActivityKey.
    const toolBlock: DaemonTranscriptBlock = {
      id: 'tool1',
      kind: 'tool',
      toolCallId: 'call-1',
      title: 'Write file',
      status: 'completed',
      toolName: 'write_file',
      preview: { kind: 'text', text: 'done' },
      clientReceivedAt: 1400,
      createdAt: 1400,
      updatedAt: 1400,
    };
    act(() => {
      testStore.setBlocks([userBlock('u1', 'start'), toolBlock]);
    });
    expect(h.getRenders()).toBe(5);
    expect(h.getLatest().summary.toolActivityMessages.length).toBeGreaterThan(
      0,
    );

    // First user prompt after tool flips userAfterPlanOrTodo (so completed todos can clear).
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'start'),
        toolBlock,
        userBlock('u2', 'next turn'),
      ]);
    });
    expect(h.getRenders()).toBe(6);

    // Further plain-text turns without new tools do NOT re-render.
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'start'),
        toolBlock,
        userBlock('u2', 'next turn'),
        assistantBlock('a2', 'ok'),
        userBlock('u3', 'plain follow-up'),
      ]);
    });
    expect(h.getRenders()).toBe(6);

    // User prompt with attachment updates attachmentActivityKey -> re-renders.
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'start'),
        toolBlock,
        userBlock('u2', 'next turn'),
        userBlock('u4', 'with image', {
          images: [
            { data: 'data:image/png;base64,AA==', mimeType: 'image/png' },
          ],
        }),
      ]);
    });
    expect(h.getRenders()).toBe(7);

    // 4. Context compression done + post-compression usage update compressionReconcileBlocks.
    const compressionBlock = assistantBlock('c1', 'compressed', {
      meta: {
        contextCompression: {
          phase: 'done',
          originalTokenCount: 1000,
          newTokenCount: 200,
        },
      } as Extract<DaemonTranscriptBlock, { kind: 'assistant' }>['meta'],
    });
    act(() => {
      testStore.setBlocks([
        userBlock('u1', 'start'),
        toolBlock,
        userBlock('u2', 'next turn'),
        userBlock('u4', 'with image', {
          images: [
            { data: 'data:image/png;base64,AA==', mimeType: 'image/png' },
          ],
        }),
        compressionBlock,
      ]);
    });
    expect(h.getRenders()).toBe(8);
    expect(
      h.getLatest().summary.compressionReconcileBlocks.map((b) => b.id),
    ).toEqual(['c1']);
  });

  it('tracks failedPrompt fields only when failedPromptMessageId is active and computes fallback turn timestamp', () => {
    const blocks = [
      userBlock('u1', 'first', { serverTimestamp: 5000 }),
      userBlock('u2', 'subagent', {
        parentToolCallId: 'call-1',
        serverTimestamp: 9000,
      }),
    ];
    expect(getFallbackUserTurnStartedAt(blocks)).toBe(5000);

    // Mid-turn steering and background notifications project as system
    // notices, so they must not become the turn-start anchor.
    expect(
      getFallbackUserTurnStartedAt([
        userBlock('prompt', 'real prompt', { serverTimestamp: 5000 }),
        userBlock('steer', 'steering', {
          serverTimestamp: 9000,
          meta: { source: 'mid_turn_message_injected' },
        }),
        userBlock('bg', 'agent finished', {
          serverTimestamp: 9500,
          meta: { source: 'background_notification' },
        }),
        userBlock('bg-start', 'agent started', {
          serverTimestamp: 9600,
          meta: { source: 'background_notification_turn_started' },
        }),
        userBlock('bg-done', 'agent completed', {
          serverTimestamp: 9700,
          meta: { source: 'background_task_completed' },
        }),
      ]),
    ).toBe(5000);

    testStore.setBlocks([userBlock('u1', 'failed prompt')]);
    const h = mountHarness({ failedPromptMessageId: null });
    expect(
      h.getLatest().summary.latestUserBlockForFailedPrompt,
    ).toBeUndefined();

    h.rerender({ failedPromptMessageId: 'u1' });
    expect(h.getLatest().summary.latestUserBlockForFailedPrompt?.id).toBe('u1');
  });

  it('treats a transcript whose only record is a filtered model-switch notice as empty', () => {
    // The projection already drops status text starting with "Model switched: ",
    // so this fixture must survive projection and be removed only by
    // filterModelSwitchMessages (source-keyed) to pin that filter.
    const modelSwitchNotice = {
      id: 's1',
      kind: 'status' as const,
      text: 'Active model is now qwen3-coder',
      source: 'model_switch_summary',
      clientReceivedAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
    };
    testStore.setBlocks([modelSwitchNotice]);
    const h = mountHarness();
    expect(h.getLatest().summary.hasVisibleMessages).toBe(false);

    // A real user turn flips it to non-empty exactly once.
    act(() => {
      testStore.setBlocks([modelSwitchNotice, userBlock('u1', 'hello')]);
    });
    expect(h.getLatest().summary.hasVisibleMessages).toBe(true);
    expect(h.getRenders()).toBe(2);
  });

  it('keeps the raw and filtered emptiness flags distinct for a notice-only session', () => {
    // The welcome placeholder gates on the raw projection; the empty state
    // gates on the filtered one. Collapsing them would show the welcome path
    // over a session that already has a record.
    testStore.setBlocks([
      {
        id: 's1',
        kind: 'status',
        text: 'Active model is now qwen3-coder',
        source: 'model_switch_summary',
        clientReceivedAt: 1000,
        createdAt: 1000,
        updatedAt: 1000,
      },
    ]);
    const h = mountHarness();
    expect(h.getLatest().summary.hasVisibleMessages).toBe(false);
    expect(h.getLatest().summary.hasProjectedMessages).toBe(true);
  });

  it('does not treat a skipped background-notification user block as visible', () => {
    testStore.setBlocks([
      {
        id: 'bg-start-u',
        kind: 'user',
        text: 'Background turn started',
        meta: { source: 'background_notification_turn_started' },
        clientReceivedAt: 1000,
        createdAt: 1000,
        updatedAt: 1000,
      },
    ]);
    const h = mountHarness();
    expect(h.getLatest().summary.hasProjectedMessages).toBe(false);
    expect(h.getLatest().summary.hasVisibleMessages).toBe(false);
  });

  it('applies the published agent-resolution overlay so root task activity stops', () => {
    // A background sub-agent whose tool block never flips terminal: only the
    // probe (mounted in the transcript leaves) learns it finished. Without the
    // shared overlay the root keeps task activity active for the session.
    const agentTool: DaemonTranscriptBlock = {
      id: 't-agent',
      kind: 'tool',
      toolCallId: 'call-agent',
      title: 'Agent',
      toolName: 'agent',
      background: true,
      status: 'in_progress',
      rawOutput: { executionMode: 'background', status: 'running' },
      preview: { kind: 'text', text: 'working' },
      clientReceivedAt: 1200,
      createdAt: 1200,
      updatedAt: 1200,
    };
    testStore.setBlocks([userBlock('u1', 'go'), agentTool]);
    const h = mountHarness();
    expect(
      hasActiveTaskActivity(h.getLatest().summary.toolActivityMessages),
    ).toBe(true);
    const before = h.getRenders();

    act(() => {
      publishBackgroundAgentResolutions(
        'session-1',
        new Map([['call-agent', { status: 'completed', durationMs: 10 }]]),
      );
    });

    expect(h.getRenders()).toBeGreaterThan(before);
    expect(
      hasActiveTaskActivity(h.getLatest().summary.toolActivityMessages),
    ).toBe(false);
  });

  it('keeps this session overlay when another session publishes', () => {
    // A subagent detail view mounts the probe for the child and its parent at
    // once; a single global slot would let one session drop the other's overlay.
    const agentTool: DaemonTranscriptBlock = {
      id: 't-agent',
      kind: 'tool',
      toolCallId: 'call-agent',
      title: 'Agent',
      toolName: 'agent',
      background: true,
      status: 'in_progress',
      rawOutput: { executionMode: 'background', status: 'running' },
      preview: { kind: 'text', text: 'working' },
      clientReceivedAt: 1200,
      createdAt: 1200,
      updatedAt: 1200,
    };
    testStore.setBlocks([userBlock('u1', 'go'), agentTool]);
    const h = mountHarness();
    act(() => {
      publishBackgroundAgentResolutions(
        'session-1',
        new Map([['call-agent', { status: 'completed' }]]),
      );
    });
    expect(
      hasActiveTaskActivity(h.getLatest().summary.toolActivityMessages),
    ).toBe(false);

    act(() => {
      publishBackgroundAgentResolutions(
        'other-session',
        new Map([['call-other', { status: 'completed' }]]),
      );
    });
    expect(
      hasActiveTaskActivity(h.getLatest().summary.toolActivityMessages),
    ).toBe(false);
  });

  it('refreshes the turn start when history prepends a prompt to unchanged tools', () => {
    const page: DaemonTranscriptBlock[] = [
      {
        id: 'thought-1',
        kind: 'thought',
        text: 'Checking results',
        clientReceivedAt: 1050,
        createdAt: 1050,
        updatedAt: 1050,
      },
      {
        id: 'tool-1',
        kind: 'tool',
        toolCallId: 'call-1',
        title: 'Read file',
        toolName: 'read_file',
        status: 'completed',
        clientReceivedAt: 1100,
        createdAt: 1100,
        updatedAt: 1100,
      },
      assistantBlock('a1', 'Done'),
    ];
    testStore.setBlocks(page);
    const h = mountHarness();
    const firstMessage = () => h.getLatest().summary.toolActivityMessages[0];
    expect(firstMessage()?.id).toBe('thought-1');

    act(() => {
      testStore.setBlocks([userBlock('u1', 'Prepare a report'), ...page]);
    });
    expect(firstMessage()).toMatchObject({ role: 'user', id: 'u1' });
  });

  it('re-projects toolActivityMessages on a same-millisecond tool payload update without re-rendering on later text chunks', () => {
    const u1 = userBlock('u1', 'track tasks');
    const toolV1: DaemonTranscriptBlock = {
      id: 't-1',
      kind: 'tool',
      toolCallId: 'call-1',
      title: 'Agent',
      toolName: 'agent',
      status: 'in_progress',
      rawOutput: { status: 'pending' },
      clientReceivedAt: 1200,
      createdAt: 1200,
      updatedAt: 1200,
    };
    testStore.setBlocks([u1, toolV1]);
    const h = mountHarness();
    const initialAttachmentKey = h.getLatest().summary.attachmentActivityKey;
    expect(
      hasActiveTaskActivity(h.getLatest().summary.toolActivityMessages),
    ).toBe(false);

    // Same id, same status, same updatedAt — only the COW block reference and
    // rawOutput/background metadata change (typical of burst/replay updates).
    const toolV2: DaemonTranscriptBlock = {
      ...toolV1,
      background: true,
      rawOutput: { executionMode: 'background', status: 'running' },
    };
    const rendersBeforeToolUpdate = h.getRenders();
    act(() => {
      testStore.setBlocks([u1, toolV2]);
    });
    expect(h.getRenders()).toBe(rendersBeforeToolUpdate + 1);
    expect(
      hasActiveTaskActivity(h.getLatest().summary.toolActivityMessages),
    ).toBe(true);
    expect(h.getLatest().summary.attachmentActivityKey).not.toBe(
      initialAttachmentKey,
    );

    // Streaming assistant text leaves toolV2's reference intact -> 0 renders.
    const rendersBeforeStream = h.getRenders();
    act(() => {
      testStore.setBlocks([u1, toolV2, assistantBlock('a1', 'working...')]);
    });
    act(() => {
      testStore.setBlocks([
        u1,
        toolV2,
        assistantBlock('a1', 'working... still going'),
      ]);
    });
    expect(h.getRenders()).toBe(rendersBeforeStream);
  });
});
