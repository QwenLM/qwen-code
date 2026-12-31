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

const terminalPanelProps = vi.hoisted(() => ({
  current: undefined as
    | {
        terminalId: string;
        unavailable?: boolean;
        onUnavailable?: (
          id: string,
          unavailable: boolean,
          replayedExit?: boolean,
        ) => void;
      }
    | undefined,
}));

vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: (props: {
    terminalId: string;
    unavailable?: boolean;
    onUnavailable?: (
      id: string,
      unavailable: boolean,
      replayedExit?: boolean,
    ) => void;
  }) => {
    terminalPanelProps.current = props;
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
  vi.unstubAllGlobals();
});

it('forwards terminal liveness and unavailable updates to the mounted panel', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const onTerminalUnavailable = vi.fn();
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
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
          onClose={() => {}}
        />
      </I18nProvider>,
    ),
  );

  expect(terminalPanelProps.current).toMatchObject({
    terminalId: 'term',
    unavailable: true,
  });
  act(() => terminalPanelProps.current?.onUnavailable?.('term', true));
  expect(onTerminalUnavailable).toHaveBeenCalledExactlyOnceWith('term', true);
});
