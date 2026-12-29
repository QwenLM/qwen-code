// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { mockWorkspace, renderApp, flush, testState } from './test/app-fixture';

function seedWriteFileTurn() {
  mockWorkspace.capabilities = {
    workspaceCwd: '/tmp/project',
    workspaces: [
      {
        id: 'primary',
        cwd: '/tmp/project',
        primary: true,
        trusted: true,
      },
    ],
  } as typeof mockWorkspace.capabilities;
  testState.messages = [
    {
      id: 'user-1',
      role: 'user',
      content: 'write the file',
    },
    {
      id: 'tools-1',
      role: 'tool_group',
      tools: [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: {
            file_path: 'src/edited.ts',
            content: 'export const edited = true;\n',
          },
        },
      ],
    },
  ];
}

describe('App unified Changes turn entry', () => {
  it('hides turn file actions when the host disables review without a handler', async () => {
    seedWriteFileTurn();
    renderApp({
      rightPanel: { items: ['files'] },
    });
    await flush();
    expect(testState.latestMessageListProps?.turnFileChanges).toBeUndefined();
  });

  it('keeps host takeover of turn file actions when built-in review is disabled', async () => {
    seedWriteFileTurn();
    const onRightPanelOpen = vi.fn();
    const { container } = renderApp({
      rightPanel: { items: ['files'] },
      onRightPanelOpen,
    });
    await vi.waitFor(async () => {
      await flush();
      expect(testState.latestMessageListProps?.turnFileChanges).toBeDefined();
    });
    expect(
      testState.latestMessageListProps?.turnFileChanges?.get('user-1'),
    ).toHaveLength(1);
    act(() => {
      testState.latestMessageListProps?.onTurnOutputOpen?.({
        id: 'review',
        kind: 'review',
        title: 'Changes',
        turnId: 'user-1',
        changes: [
          {
            path: 'src/edited.ts',
            status: 'created',
            toolCallId: 'write-1',
            isArtifact: false,
            diffs: [],
          },
        ],
        workspaceCwd: '/tmp/project',
      });
    });
    expect(onRightPanelOpen).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'review' }),
    );
    expect(container.textContent).not.toContain('Failed to restore panel');
  });

  it('does not re-enable disabled sidebar Changes entries for host callbacks', async () => {
    seedWriteFileTurn();
    const { container } = renderApp({
      rightPanel: { items: ['files'] },
      onFileReviewOpen: vi.fn(),
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(testState.latestArtifactPanelProps?.items).toEqual(['files']);
    });
  });

  it('keeps changeOverview-only sidebar free of Turn for host callbacks', async () => {
    seedWriteFileTurn();
    const { container } = renderApp({
      rightPanel: { items: ['changeOverview'] },
      onFileReviewOpen: vi.fn(),
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await vi.waitFor(async () => {
      await flush();
      expect(testState.latestArtifactPanelProps?.items).toEqual([
        'changeOverview',
      ]);
      expect(testState.latestArtifactPanelProps?.tabs).toBeDefined();
    });
  });

  it('falls back to built-in turn review when the host returns false', async () => {
    seedWriteFileTurn();
    const onRightPanelOpen = vi.fn().mockReturnValue(false);
    renderApp({
      rightPanel: { items: ['files'] },
      onRightPanelOpen,
    });
    await vi.waitFor(async () => {
      await flush();
      expect(testState.latestMessageListProps?.turnFileChanges).toBeDefined();
    });
    act(() => {
      testState.latestMessageListProps?.onTurnOutputOpen?.({
        id: 'review',
        kind: 'review',
        title: 'Changes',
        turnId: 'user-1',
        changes: [
          {
            path: 'src/edited.ts',
            status: 'created',
            toolCallId: 'write-1',
            isArtifact: false,
            diffs: [],
          },
        ],
        workspaceCwd: '/tmp/project',
      });
    });
    await vi.waitFor(async () => {
      await flush();
      expect(onRightPanelOpen).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'review' }),
      );
      const panelProps = testState.latestArtifactPanelProps;
      expect(panelProps?.items).toEqual(['files']);
      const reviewTab = panelProps?.tabs.find((tab) => tab.kind === 'review');
      expect(reviewTab).toBeDefined();
      expect(reviewTab?.allowTurnFallback).toBe(true);
    });
  });
});
