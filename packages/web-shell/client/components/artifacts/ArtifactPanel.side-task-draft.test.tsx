/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import { ArtifactPanel, type ArtifactPanelTab } from './ArtifactPanel';
import type { SideTaskPanelProps } from './SideTaskPanel';

let captured: SideTaskPanelProps | undefined;

vi.mock('./SideTaskPanel', () => ({
  SideTaskPanel: (props: SideTaskPanelProps) => {
    captured = props;
    return null;
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useConnection: () => ({
    sessionId: 'active-session',
    clientId: 'active-viewer',
  }),
  useWorkspace: () => ({}),
  useWorkspaceActions: () => ({}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(cleanupReact);

const baseProps = {
  artifacts: [],
  reviewChanges: [],
  selectedReviewPath: null,
  sideTaskAvailable: true,
  onSelectTab: () => {},
  onCloseTab: () => {},
  onOpenFilePreview: () => {},
  onClose: () => {},
};

it('forwards draft and recovery callbacks to SideTaskPanel', () => {
  const draft: NonNullable<
    Extract<ArtifactPanelTab, { kind: 'side_task' }>['draft']
  > = {};
  const onRecoverSideTaskDraft = vi.fn(() => true);
  const draftTab: ArtifactPanelTab = {
    id: 'side-task:draft:1',
    kind: 'side_task',
    title: 'Side task',
    parentSessionId: 'active-session',
    workspaceCwd: '/tmp/project',
    draft,
  };
  const panel = (activeTabId: string | null, tabs: ArtifactPanelTab[]) => (
    <I18nProvider language="en">
      <ArtifactPanel
        {...baseProps}
        tabs={tabs}
        activeTabId={activeTabId}
        onCreateSideTask={vi.fn()}
        onRecoverSideTaskDraft={onRecoverSideTaskDraft}
      />
    </I18nProvider>
  );
  const container = mountReact(panel(draftTab.id, [draftTab]));
  expect(captured?.draft).toBe(draft);
  expect(captured?.onRecoverDraft).toBe(onRecoverSideTaskDraft);
  const pending = {
    sessionId: 'gone',
    text: 'recover',
    choices: {},
    images: undefined,
    files: undefined,
    metadata: undefined,
  };
  act(() => {
    captured?.onRecoverDraft?.(draftTab.id, pending);
  });
  expect(onRecoverSideTaskDraft).toHaveBeenCalledWith(draftTab.id, pending);

  const boundTab: ArtifactPanelTab = {
    ...draftTab,
    sessionId: 'gone',
    draft: { pending, childUnavailable: true },
  };
  rerenderReact(container, panel(boundTab.id, [boundTab]));
  expect(captured?.draft?.childUnavailable).toBe(true);
  expect(captured?.onRecoverDraft).toBe(onRecoverSideTaskDraft);
});
