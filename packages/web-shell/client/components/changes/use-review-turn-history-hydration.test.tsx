// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import { useReviewTurnHistoryHydration } from './use-review-turn-history-hydration';

type ReviewTab = Extract<ArtifactPanelTab, { kind: 'review' }>;

const baseTab: ReviewTab = {
  id: 'review',
  kind: 'review',
  title: 'Changes',
  workspaceCwd: '/repo',
  sourceSessionId: 'session-a',
  sourceTurnId: 'turn-1',
  sourceToolCallIds: ['write-old'],
  initialScope: 'uncommitted',
  changes: [],
  unfilteredChanges: [],
  needsTurnHistory: true,
};

function transcriptPage(file?: {
  toolCallId: string;
  path: string;
  content: string;
}) {
  return {
    v: 1,
    sessionId: 'session-a',
    events: file
      ? [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'tool_call',
              toolCallId: file.toolCallId,
              title: 'Write file',
              status: 'completed',
              rawInput: { file_path: file.path, content: file.content },
              _meta: { toolName: 'write_file' },
            },
          },
        ]
      : [],
    hasMore: false,
  };
}

describe('useReviewTurnHistoryHydration', () => {
  afterEach(() => {
    cleanup();
  });

  function setup() {
    let currentOwner = 1;
    const requests: Array<(value: unknown) => void> = [];
    const client = {
      getSessionTranscriptPage: vi.fn(
        () =>
          new Promise((resolve) => {
            requests.push(resolve);
          }),
      ),
      listSessionArtifacts: vi.fn().mockResolvedValue({ artifacts: [] }),
    };
    const ownerGuard = {
      capture: () => {
        const captured = currentOwner;
        return { isCurrent: () => captured === currentOwner };
      },
    };
    let tabs: ArtifactPanelTab[] = [baseTab];
    const setTabs = (
      updater:
        | ArtifactPanelTab[]
        | ((current: ArtifactPanelTab[]) => ArtifactPanelTab[]),
    ) => {
      tabs = typeof updater === 'function' ? updater(tabs) : updater;
    };
    const { result } = renderHook(() =>
      useReviewTurnHistoryHydration({
        client,
        currentSessionId: 'session-a',
        currentArtifactsRef: { current: [] },
        filterReviewChanges: async (changes) => changes,
        ownerGuard,
        setTabs,
        unavailableMessage: 'unavailable',
        maxPages: 10,
      }),
    );
    return {
      result,
      client,
      requests,
      getTabs: () => tabs,
      switchOwner: () => {
        currentOwner += 1;
      },
    };
  }

  it('reuses an in-flight request while the initiating owner is current', async () => {
    const harness = setup();
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = harness.result.current(baseTab);
      second = harness.result.current(baseTab);
    });
    expect(harness.requests).toHaveLength(1);
    expect(harness.client.getSessionTranscriptPage).toHaveBeenCalledTimes(1);

    await act(async () => {
      harness.requests[0]!(
        transcriptPage({
          toolCallId: 'write-old',
          path: 'src/old.ts',
          content: 'export const old = true;\n',
        }),
      );
      await Promise.all([first, second]);
    });

    const tab = harness.getTabs()[0];
    expect(tab?.kind).toBe('review');
    expect(tab?.kind === 'review' && tab.changes).toHaveLength(1);
    expect(tab?.kind === 'review' && tab.needsTurnHistory).toBeUndefined();
  });

  it('starts a fresh request when the cached request owner is stale', async () => {
    const harness = setup();
    let first!: Promise<void>;
    act(() => {
      first = harness.result.current(baseTab);
    });
    expect(harness.requests).toHaveLength(1);

    harness.switchOwner();
    let retry!: Promise<void>;
    act(() => {
      retry = harness.result.current(baseTab);
    });
    expect(harness.requests).toHaveLength(2);

    await act(async () => {
      harness.requests[0]!(transcriptPage());
      await first;
    });
    const staleTab = harness.getTabs()[0];
    expect(staleTab?.kind === 'review' && staleTab.needsTurnHistory).toBe(true);

    await act(async () => {
      harness.requests[1]!(
        transcriptPage({
          toolCallId: 'write-old',
          path: 'src/old.ts',
          content: 'export const old = true;\n',
        }),
      );
      await retry;
    });
    const restoredTab = harness.getTabs()[0];
    expect(restoredTab?.kind).toBe('review');
    expect(restoredTab?.kind === 'review' && restoredTab.changes).toHaveLength(
      1,
    );
    expect(
      restoredTab?.kind === 'review' && restoredTab.needsTurnHistory,
    ).toBeUndefined();
  });
});
