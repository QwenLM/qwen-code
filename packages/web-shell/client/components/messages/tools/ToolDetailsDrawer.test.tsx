// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../../adapters/types';
import { I18nProvider } from '../../../i18n';
import { WebShellPortalRootContext } from '../../../portalRoot';
import { OpenTrajectory } from '../../../trajectory/TrajectoryLink';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from './ToolDetailsContext';
import { ToolGroup } from '../ToolGroup';
import { ToolDetailsDrawerScope } from './ToolDetailsDrawer';

vi.mock('../../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLElement;
let portal: HTMLElement;
const tool: ACPToolCall = {
  callId: 'local',
  toolName: 'weather_lookup',
  args: { city: 'Paris' },
  status: 'completed',
  rawOutput: 'Clear skies',
};

beforeEach(() => {
  host = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(host, portal);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  portal.remove();
});

function render(
  tools: ACPToolCall[],
  {
    sessionId = 'one',
    workspaceCwd = '/a',
    jump,
    load,
  }: {
    sessionId?: string;
    workspaceCwd?: string;
    jump?: () => void;
    load?: ToolDetailsLoader;
  } = {},
) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <OpenTrajectory.Provider value={jump}>
            <ToolDetailsContext.Provider value={load}>
              <ToolDetailsDrawerScope
                sessionId={sessionId}
                workspaceCwd={workspaceCwd}
              >
                <ToolGroup tools={tools} sourceRecordIds={['message']} />
              </ToolDetailsDrawerScope>
            </ToolDetailsContext.Provider>
          </OpenTrajectory.Provider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}

const details = () =>
  host.querySelector<HTMLButtonElement>('[aria-label="Tool details"]');
const dialog = () => portal.querySelector('[role="dialog"]');

it('opens a scoped dialog without expanding and follows the mounted call', () => {
  render([{ ...tool, status: 'in_progress', rawOutput: undefined }]);
  const inline = host.querySelector<HTMLButtonElement>('[aria-expanded]')!;
  act(() => details()!.click());
  expect(inline.getAttribute('aria-expanded')).toBe('false');
  expect(dialog()?.textContent).toContain('Running');
  render([tool]);
  expect(dialog()?.textContent).toContain('Paris');
  expect(dialog()?.textContent).toContain('Clear skies');
  expect(dialog()?.textContent).not.toContain('Show in trajectory');
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(dialog()).not.toBeNull();
  act(() =>
    portal.querySelector<HTMLButtonElement>('[aria-label="close"]')!.click(),
  );
  expect(dialog()).toBeNull();
  act(() => inline.click());
  expect(host.textContent).toContain('Clear skies');
});

it.each([{ sessionId: 'two' }, { workspaceCwd: '/b' }])(
  'drops the drawer even with the same call ID in %o',
  (scope) => {
    render([tool]);
    act(() => details()!.click());
    expect(dialog()).not.toBeNull();
    render([tool], scope);
    expect(dialog()).toBeNull();
    render([tool]);
    expect(dialog()).toBeNull();
  },
);

it('uses the latest provider ID and call records in a group', () => {
  const jump = vi.fn();
  const other = { ...tool, callId: 'other' };
  render([tool, other], { jump });
  act(() => host.querySelector<HTMLButtonElement>('[aria-expanded]')!.click());
  act(() => details()!.click());
  render(
    [
      { ...tool, toolCallId: '  provider  ', sourceRecordIds: ['record'] },
      other,
    ],
    { jump },
  );
  const locate = Array.from(portal.querySelectorAll('button')).find((el) =>
    el.textContent?.includes('Show in trajectory'),
  );
  act(() => locate!.click());
  expect(jump).toHaveBeenCalledWith({
    callId: 'provider',
    records: ['record'],
  });
  expect(dialog()).toBeNull();
});

it('shows the display path and read content, not hidden payload fields', () => {
  render([
    {
      ...tool,
      toolName: 'read_file',
      args: { file_path: '/outside/notes.txt', internal: 'hidden argument' },
      rawOutput: { text: 'visible content', internal: 'hidden output' },
    },
  ]);
  act(() => details()!.click());
  expect(dialog()?.textContent).toContain('notes.txt');
  expect(dialog()?.textContent).toContain('visible content');
  expect(dialog()?.textContent).not.toMatch(/outside|hidden/);
});

it('never substitutes cancelled input echoes for output', () => {
  render([
    {
      ...tool,
      wasCancelled: true,
      rawOutput: { text: 'input echo', reason: 'input echo' },
    },
  ]);
  act(() => details()!.click());
  expect(dialog()?.textContent).toContain('Cancelled');
  expect(dialog()?.textContent).not.toContain('input echo');
});

it('does not load missing fields or opt managed rows in', () => {
  const empty = { ...tool, args: undefined, rawOutput: undefined };
  const load = vi.fn<ToolDetailsLoader>();
  render([empty], { load });
  expect(details()).toBeNull();
  expect(load).not.toHaveBeenCalled();
  render([empty]);
  act(() => details()!.click());
  expect(dialog()?.textContent).toContain('Output is unavailable');
});

it.each(['agent', 'Monitor'])(
  'keeps the dedicated %s interaction',
  (toolName) => {
    render([{ ...tool, toolName }]);
    expect(details()).toBeNull();
  },
);
