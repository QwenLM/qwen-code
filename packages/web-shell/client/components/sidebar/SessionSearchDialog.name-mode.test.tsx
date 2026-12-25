/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// Name-mode pins rendered with the real useSessionSearch (no vi.mock): the
// matched-workspace exemption and the empty-fallback must hold against the
// hook's own needle filter.

import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SessionSearchDialog } from './SessionSearchDialog';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type Props = ComponentProps<typeof SessionSearchDialog>;
let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
let trigger: HTMLButtonElement;
let props: Props;

function Host({ options }: { options: Props }) {
  const [open, setOpen] = useState(true);
  return (
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portal}>
        {open && (
          <SessionSearchDialog
            {...options}
            onClose={() => {
              options.onClose();
              setOpen(false);
            }}
          />
        )}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

async function render(overrides: Partial<Props> = {}) {
  await act(async () =>
    root.render(<Host options={{ ...props, ...overrides }} />),
  );
}

function input() {
  return portal.querySelector<HTMLInputElement>('input')!;
}

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function session(
  sessionId: string,
  displayName: string,
  workspaceCwd?: string,
): DaemonSessionSummary {
  return {
    sessionId,
    displayName,
    workspaceCwd,
    updatedAt: '2026-12-01T00:00:00.000Z',
  } as DaemonSessionSummary;
}

function rows() {
  return Array.from(portal.querySelectorAll<HTMLElement>('[role="option"]'));
}

beforeEach(() => {
  container = document.createElement('div');
  portal = document.createElement('div');
  trigger = document.createElement('button');
  trigger.textContent = 'Search';
  document.body.append(container, portal, trigger);
  root = createRoot(container);
  props = {
    client: undefined,
    initialSessions: [],
    workspaces: [
      { cwd: '/a', displayName: 'Alpha' },
      { cwd: '/b', displayName: 'Beta' },
    ],
    includeStandalone: false,
    organizationEnabled: true,
    qualified: true,
    catalogKey: '',
    onClose: () => {},
    onSelect: () => {},
    onQueryChange: () => {},
    restoreFocus: trigger,
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
  trigger.remove();
});

it("lists the matched workspace's sessions even when their text does not match the query", async () => {
  props.initialSessions = [session('s1', 'Deploy notes', '/b')];
  await render();
  await type('beta');
  const rendered = rows();
  expect(rendered).toHaveLength(1);
  expect(rendered[0]!.textContent).toContain('Deploy notes');
  expect(portal.textContent).not.toContain('No sessions found');
});

it('keeps a text-matching row when the name hit matches a different workspace', async () => {
  props.initialSessions = [session('s2', 'Alpha rollout', '/b')];
  await render();
  await type('alpha');
  const rendered = rows();
  expect(rendered).toHaveLength(1);
  expect(rendered[0]!.textContent).toContain('Alpha rollout');
  expect(portal.textContent).not.toContain('No sessions found');
});

it('keeps text filtering when every searchable workspace matches', async () => {
  props.initialSessions = [
    session('s1', 'Deploy notes', '/a'),
    session('s2', 'Alpha rollout', '/a'),
  ];
  await render({ qualified: false, primaryWorkspaceCwd: '/a' });
  await type('alpha');
  expect(rows()).toHaveLength(1);
  expect(rows()[0]!.textContent).toContain('Alpha rollout');
});
