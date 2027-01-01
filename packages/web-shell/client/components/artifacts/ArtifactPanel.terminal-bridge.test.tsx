/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { TerminalBridge } from '../terminal/TerminalAi';
import { ArtifactPanel, type ArtifactPanelTab } from './ArtifactPanel';

const captured = vi.hoisted(
  () => new Map<string, { bridge?: TerminalBridge }>(),
);

vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: (props: { terminalId: string; bridge?: TerminalBridge }) => {
    captured.set(props.terminalId, { bridge: props.bridge });
    return null;
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWorkspace: () => ({ capabilities: {} }),
  useWorkspaceActions: () => ({}),
  useActions: () => ({}),
  useConnection: () => ({}),
}));

const container = document.createElement('div');
let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
  captured.clear();
});

function renderPanel(
  tabs: ArtifactPanelTab[],
  activeTabId: string,
  terminalBridge: TerminalBridge,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!root) {
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={tabs}
          activeTabId={activeTabId}
          terminalBridge={terminalBridge}
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onOpenFilePreview={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
}

function bridge(cwd: string, sessionId = 'session-1'): TerminalBridge {
  return {
    composer: {
      scope: 'one',
      enabled: true,
      isCurrent: () => true,
      editor: { current: null },
    } as unknown as TerminalBridge['composer'],
    cwd,
    sessionId,
    dismiss: vi.fn(),
  };
}

const one = {
  id: 'term-one',
  kind: 'terminal' as const,
  title: 'One',
  workspaceCwd: '/a',
  sessionId: 'session-1',
  initialized: true,
};
const two = {
  id: 'term-two',
  kind: 'terminal' as const,
  title: 'Two',
  workspaceCwd: '/a',
  sessionId: 'session-1',
  initialized: true,
};
const other = {
  id: 'term-other',
  kind: 'terminal' as const,
  title: 'Other',
  workspaceCwd: '/b',
  sessionId: 'session-1',
  initialized: true,
};
const foreign = {
  id: 'term-foreign',
  kind: 'terminal' as const,
  title: 'Foreign',
  workspaceCwd: '/a',
  sessionId: 'session-2',
  initialized: true,
};

it('passes the terminal bridge only to the active matching workspace pane', () => {
  const matching = bridge('/a');
  renderPanel([one, two], 'term-one', matching);
  expect(captured.get('term-one')?.bridge).toBe(matching);
  expect(captured.get('term-two')?.bridge).toBeUndefined();

  renderPanel([one, other], 'term-other', matching);
  expect(captured.get('term-one')?.bridge).toBeUndefined();
  expect(captured.get('term-other')?.bridge).toBeUndefined();

  const otherWorkspace = bridge('/b');
  renderPanel([one, other], 'term-other', otherWorkspace);
  expect(captured.get('term-one')?.bridge).toBeUndefined();
  expect(captured.get('term-other')?.bridge).toBe(otherWorkspace);
});

it('withholds the bridge from an active terminal in another session', () => {
  const matching = bridge('/a');
  renderPanel([foreign, one], 'term-foreign', matching);
  expect(captured.get('term-foreign')?.bridge).toBeUndefined();
  expect(captured.get('term-one')?.bridge).toBeUndefined();
});
