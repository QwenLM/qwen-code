/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ArtifactPanel } from './ArtifactPanel';

type TerminalPanelProps = {
  terminalId: string;
  active?: boolean;
  enabled?: boolean;
  unavailable?: boolean;
  onUnavailable?: (
    id: string,
    unavailable: boolean,
    replayedExit?: boolean,
  ) => void;
  onLive?: (id: string) => () => void;
};

const terminalPanelProps = vi.hoisted(
  () => new Map<string, TerminalPanelProps>(),
);

vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: (props: TerminalPanelProps) => {
    terminalPanelProps.set(props.terminalId, props);
    return (
      <div data-testid="terminal-panel" data-terminal-id={props.terminalId} />
    );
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
let root: ReturnType<typeof createRoot>;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  terminalPanelProps.clear();
  vi.unstubAllGlobals();
});

it('forwards terminal liveness, state and unavailable updates to mounted panels', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const onTerminalUnavailable = vi.fn();
  const onTerminalLive = vi.fn();
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            {
              id: 'live',
              kind: 'terminal',
              title: 'Live',
              initialized: true,
            },
            {
              id: 'term',
              kind: 'terminal',
              title: 'Shell',
              unavailable: true,
            },
          ]}
          activeTabId="term"
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onTerminalUnavailable={onTerminalUnavailable}
          onTerminalLive={onTerminalLive}
          onClose={() => {}}
        />
      </I18nProvider>,
    ),
  );

  expect(terminalPanelProps.get('term')).toMatchObject({
    terminalId: 'term',
    unavailable: true,
    active: true,
  });
  const live = terminalPanelProps.get('live');
  expect(live?.terminalId).toBe('live');
  expect(live?.unavailable).toBeUndefined();
  expect(live?.active).toBe(false);
  expect(live?.enabled).toBe(true);

  act(() => terminalPanelProps.get('term')?.onUnavailable?.('term', true));
  expect(onTerminalUnavailable).toHaveBeenCalledExactlyOnceWith('term', true);
  const unregister = vi.fn();
  onTerminalLive.mockReturnValue(unregister);
  expect(live?.onLive?.('live')).toBe(unregister);
  expect(onTerminalLive).toHaveBeenCalledExactlyOnceWith('live');
});
