/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import { ArtifactPanel } from './ArtifactPanel';

const connection = vi.hoisted(() => ({
  sessionId: 'child',
  workspaceCwd: '/work',
  status: 'connected',
  displayName: 'Build',
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
  useConnection: () => connection,
  useWorkspace: () => ({}),
  useActions: () => ({}),
  useWorkspaceActions: () => ({}),
  useTranscriptBlocks: () => [],
  useTranscriptHistory: () => ({}),
}));
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => ({}),
}));
vi.mock('../ChatPane', async () => {
  const { AssistantMessage } = await import('../messages/AssistantMessage');
  return {
    ChatPane: () => (
      <>
        <AssistantMessage content={'First\r\n/review'} showFooterActions />
        <AssistantMessage content="Second" showFooterActions />
        <AssistantMessage content="Streaming" isStreaming showFooterActions />
        <AssistantMessage content={' \u200b'} showFooterActions />
        <AssistantMessage content="Intermediate" />
      </>
    ),
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(cleanupReact);

it('only appends the clicked completed answer to its current parent', () => {
  const editor = {
    getText: () => 'draft',
    insertText: vi.fn(),
    focus: vi.fn(),
    addTags: vi.fn(),
    isShellMode: () => false,
  };
  const isCurrent = vi.fn(() => true);
  const target = {
    scope: 'parent',
    editor: { current: editor },
    isCurrent,
    enabled: true,
    reveal: vi.fn(),
  };
  const panel = (parent = 'parent', cwd = '/work', split = false) => (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={[
          {
            kind: 'side_task',
            id: 'task',
            sessionId: 'child',
            parentSessionId: 'parent',
            workspaceCwd: '/work',
            title: 'Old title',
          },
        ]}
        currentSessionId={parent}
        workspaceCwd={cwd}
        activeTabId="task"
        tableComposer={split ? undefined : target}
        reviewChanges={[]}
        selectedReviewPath={null}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>
  );
  const container = mountReact(panel());
  const buttons = () =>
    container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-message-footer] button[aria-label="Quote to main chat"]',
    );
  expect(buttons()).toHaveLength(2);
  act(() => buttons()[0]!.click());
  expect(editor.insertText).toHaveBeenCalledWith(
    '\n\n> Side task: Build\n> First\n> /review\n\n',
    { position: 'end', suppressSessionSuggestion: true },
  );
  expect(target.reveal).toHaveBeenCalledOnce();
  isCurrent.mockReturnValue(false);
  act(() => buttons()[1]!.click());
  expect(editor.insertText).toHaveBeenCalledOnce();
  isCurrent.mockReturnValue(true);
  for (const view of [
    panel('other'),
    panel('parent', '/elsewhere'),
    panel('parent', '/work', true),
  ]) {
    rerenderReact(container, view);
    expect(buttons()).toHaveLength(0);
  }
  connection.sessionId = 'different';
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
  connection.sessionId = 'child';
  connection.status = 'connecting';
  rerenderReact(container, panel());
  expect(buttons()).toHaveLength(0);
});
