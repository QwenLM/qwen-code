// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ManagedStandaloneApp } from '../../ManagedStandaloneApp';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import styles from '../sidebar/WebShellSidebar.module.css';

vi.mock('./WorkspaceBindingCreator', () => ({
  WorkspaceBindingCreator: () => <input data-draft />,
}));

const options = {
  productScope: 'sidebar-test',
  agentId: 'agent',
  enableWorkspaceBinding: true,
};
let host: HTMLDivElement;
let root: Root;
const queries: { archiveState: string; titleQuery?: string }[] = [];

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  queries.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/managed/boot'))
      return Response.json({ ...options, mode: 'managed', managedOnly: true });
    if (url.endsWith('/workspaces/query'))
      return Response.json({
        capabilities: { workspaceBinding: true },
        data: [{ workspaceId: 'project', displayName: 'My project' }],
      });
    if (!url.endsWith('/sessions/query')) throw new Error(url);
    const request = JSON.parse(String(init.body));
    queries.push(request);
    const archived = request.archiveState === 'archived';
    return Response.json({
      data: [
        {
          sessionId: archived ? 'old' : 'current',
          status: archived ? 'archived' : 'active',
          title: archived ? 'Old task' : 'Current task',
          workspace: { workspaceId: 'project', cwdRelative: '.' },
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
          lastSequence: 0,
          capabilities: { rename: true },
        },
      ],
      hasMore: false,
    });
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function boot() {
  await act(async () =>
    root.render(<ManagedStandaloneApp>{() => null}</ManagedStandaloneApp>),
  );
}

it('groups gateway sessions, keeps the draft mounted and queries archives only on demand', async () => {
  await boot();
  const aside = host.querySelector('aside')!;
  expect(
    aside.querySelector('[data-managed-workspace="project"]')?.textContent,
  ).toContain('My project');
  expect(
    aside.querySelector('[data-managed-session-id="current"]'),
  ).not.toBeNull();
  expect(queries.map((q) => q.archiveState)).toEqual(['unarchived']);
  const draft = host.querySelector('[data-draft]');
  expect(draft).not.toBeNull();
  const toggle = aside.querySelector<HTMLButtonElement>(
    '[data-web-shell-sidebar-collapse]',
  )!;
  await act(async () => toggle.click());
  expect(aside.classList.contains(styles.collapsed)).toBe(true);
  await act(async () => toggle.click());
  await act(async () =>
    Array.from(aside.querySelectorAll('button'))
      .find((button) => button.textContent === 'Archived')!
      .click(),
  );
  expect(queries.at(-1)?.archiveState).toBe('archived');
  expect(aside.querySelector('[data-managed-session-id="old"]')).not.toBeNull();
  expect(aside.querySelector('[data-managed-session-id="current"]')).toBeNull();
  await act(async () =>
    aside.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')!.click(),
  );
  expect(queries.map((q) => q.archiveState)).toEqual([
    'unarchived',
    'archived',
    'archived',
  ]);
  await act(async () =>
    aside
      .querySelector<HTMLButtonElement>('[aria-label="Search session titles"]')!
      .click(),
  );
  const dialog = host.querySelector('[data-web-shell-dialog]')!;
  const input = dialog.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Old');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(queries.at(-1)).toMatchObject({
    archiveState: 'archived',
    titleQuery: 'Old',
  });
  expect(
    dialog.querySelector('[data-managed-session-id="old"]'),
  ).not.toBeNull();
  expect(host.querySelector('[data-draft]')).toBe(draft);
});

it('opens a compact drawer, isolates the conversation and returns focus on Escape', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-controls][aria-expanded="false"]',
  )!;
  await act(async () => trigger.click());
  expect(
    host.querySelector(
      'aside[data-compact][data-action-sheet] [aria-haspopup="dialog"]',
    ),
  ).not.toBeNull();
  expect(
    host.querySelector('aside [data-managed-session-id]')?.textContent,
  ).toContain('Created');
  expect(trigger.parentElement?.inert).toBe(true);
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(trigger.parentElement?.inert).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it('dismisses the drawer from a focused row menu trigger, except during IME composition', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-controls][aria-expanded="false"]',
  )!;
  await act(async () => trigger.click());
  const more = host.querySelector<HTMLButtonElement>(
    'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
  )!;
  const escape = (init: KeyboardEventInit) =>
    act(async () => {
      more.focus();
      more.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    });
  await escape({ isComposing: true });
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  await escape({ keyCode: 229 });
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  await escape({});
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
});

it('does not reopen a dismissed touch sheet after a desktop round trip', async () => {
  vi.stubGlobal('innerWidth', 390);
  await boot();
  const show = () =>
    act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          'button[aria-controls][aria-expanded="false"]',
        )!
        .click();
    });
  const resize = (width: number) =>
    act(async () => {
      vi.stubGlobal('innerWidth', width);
      window.dispatchEvent(new Event('resize'));
    });
  const sheet = '[data-web-shell-session-action-sheet][data-state="open"]';
  await show();
  await act(async () =>
    host
      .querySelector<HTMLButtonElement>(
        'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
      )!
      .click(),
  );
  expect(host.querySelector(sheet)).not.toBeNull();
  await resize(1280);
  expect(host.querySelector(sheet)).toBeNull();
  await resize(390);
  await show();
  expect(
    host.querySelector(
      'aside [data-managed-session-id] button[aria-haspopup="dialog"]',
    ),
  ).not.toBeNull();
  expect(host.querySelector(sheet)).toBeNull();
});

it('leaves a directly embedded shell on its original inline navigation', async () => {
  await act(async () =>
    root.render(
      <ManagedAgentWebShell {...options} baseUrl={window.location.origin} />,
    ),
  );
  expect(host.querySelector('nav')?.textContent).toContain('Current task');
  expect(host.querySelector('aside')).toBeNull();
  expect(host.querySelector('input[type="search"]')).not.toBeNull();
});
